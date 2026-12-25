import type { BindingScope, BuiltInRoleId, DisableIdentityRequest } from '@exponetdb/contracts'
import type { Tx } from '@exponetdb/control-store'
import { newId, type OAuthClientId } from '@exponetdb/kernel'
import type { ExecutionContext, PlanRecord } from '@exponetdb/operations'
import { exportJWK, generateKeyPair, SignJWT } from 'jose'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import {
  accessReview,
  auditRequest,
  changeResponsible,
  countAccountsLeftBehind,
  disableIdentity,
  getIdentity,
  isAuthError,
  oauth,
  planIdentityChange,
  type ResponsibilityChoices,
  readResponsibilities,
  type SessionContext,
} from '../src/index.ts'
import {
  type AccessHarness,
  accessHarness,
  apply,
  bindRole,
  idn,
  invitePerson,
  signIn,
  work,
} from './support/access.ts'
import { type Enrolled, enrollFirstOwner, type Harness, harness, meta } from './support/flows.ts'

/**
 * What a person leaves behind (identity.md §5, §7), against PostgreSQL: a
 * service account never outlives its responsible person unnoticed. Every
 * test has people and accounts of its own.
 */
let h: Harness
let a: AccessHarness
let owner: Enrolled
let session: SessionContext
let n = 0

type Request = Awaited<ReturnType<typeof auditRequest>>
async function change<T>(fn: (tx: Tx, request: Request) => Promise<T>): Promise<T> {
  const request = await auditRequest(h.deps.keys, meta())
  return h.deps.store.transaction('test.change', (tx) => fn(tx, request))
}

async function refused(
  promise: Promise<unknown>,
): Promise<{ readonly code: string; readonly details: unknown } | undefined> {
  try {
    await promise
    return undefined
  } catch (error) {
    if (isAuthError(error)) return { code: error.code, details: error.details }
    throw error
  }
}

/** An active person with a role, signed in. */
async function person(role?: BuiltInRoleId, scope?: BindingScope) {
  const enrolled = await invitePerson(h, session, `person-${++n}@example.test`)
  if (role !== undefined) await bindRole(h, a, session, enrolled.identityId, role, scope)
  return { id: idn(enrolled.identityId), session: await signIn(h, enrolled) }
}
type Person = Awaited<ReturnType<typeof person>>

async function account(by: SessionContext, role?: BuiltInRoleId) {
  const id = await change((tx, request) =>
    oauth.createServiceAccount(tx, h.deps, by, request, { displayName: `ci ${++n}` }),
  )
  if (role !== undefined) await bindRole(h, a, session, id, role)
  return id
}

const authority = {
  scopes: ['targets.read' as const],
  restrictions: { tiers: ['nonprod' as const], targets: { kind: 'all' as const } },
  lifetimeDays: 30,
}
const key = (by: SessionContext, accountId: Person['id']) =>
  change((tx, request) => oauth.createApiKey(tx, h.deps, by, request, accountId, authority))

/** A key pair a person made, with its public half as they would register it. */
async function pairOf(
  by: Person | { readonly id: Person['id']; readonly session: SessionContext },
) {
  const pair = await generateKeyPair('ES256', { extractable: true })
  const { x, y } = await exportJWK(pair.publicKey)
  return {
    by: by.session,
    privateKey: pair.privateKey,
    jwk: {
      kty: 'EC' as const,
      crv: 'P-256' as const,
      x: String(x),
      y: String(y),
      kid: `k${++n}`,
      alg: 'ES256' as const,
      use: 'sig' as const,
    },
  }
}
type Pair = Awaited<ReturnType<typeof pairOf>>
const registerKeys = (by: SessionContext, accountId: Person['id'], ...pairs: Pair[]) =>
  change((tx, request) =>
    oauth.registerServiceClient(
      tx,
      h.deps,
      by,
      request,
      accountId,
      pairs.map((p) => p.jwk),
    ),
  )
const replaceKeys = (by: SessionContext, accountId: Person['id'], ...pairs: Pair[]) =>
  change((tx, request) =>
    oauth.replaceServiceClientKeys(
      tx,
      h.deps,
      by,
      request,
      accountId,
      pairs.map((p) => p.jwk),
    ),
  )
const grantFor = (by: SessionContext, accountId: Person['id']) =>
  change((tx, request) => oauth.createMachineGrant(tx, h.deps, by, request, accountId, authority))
async function machineGrant(by: SessionContext, grantBy: SessionContext, accountId: Person['id']) {
  await registerKeys(by, accountId, await pairOf({ id: accountId, session: by }))
  return grantFor(grantBy, accountId)
}

/** Whether the token endpoint gives the holder of this private key an access token now. */
async function tokenWith(
  pair: Pair,
  clientId: string,
  through: (tx: Tx) => Tx = (tx) => tx,
): Promise<string | undefined> {
  const issuer = h.deps.config.publicOrigin
  const assertion = await new SignJWT({ jti: `j${++n}-${Date.now()}` })
    .setProtectedHeader({ alg: 'ES256', kid: pair.jwk.kid })
    .setIssuer(clientId)
    .setSubject(clientId)
    .setAudience(issuer)
    .setIssuedAt()
    .setExpirationTime('1m')
    .sign(pair.privateKey)
  const params = new URLSearchParams({
    grant_type: 'client_credentials',
    client_assertion_type: 'urn:ietf:params:oauth:client-assertion-type:jwt-bearer',
    client_assertion: assertion,
  })
  return h.deps.store.transaction('test.token', async (inner) => {
    const tx = through(inner)
    const client = await oauth.readClient(tx, clientId as OAuthClientId)
    if (client === undefined) return undefined
    if (!(await oauth.verifyClientAssertion(tx, h.deps, client, assertion)).ok) return undefined
    const parsed = oauth.parseProtocolParams(params.toString(), 16_384)
    if (parsed === undefined) return undefined
    const out = await oauth.clientCredentialsGrant(tx, client, parsed, issuer)
    return out.ok ? out.response.access_token : undefined
  })
}
const gone = (id: Person['id'], to = 'disabled') =>
  h.withoutGuards(async (c) => {
    await c.query(`UPDATE auth.identities SET state = $2 WHERE identity_id = $1`, [id, to])
  })

const works = async (secret: string) =>
  (await oauth.authenticateBearer(h.deps.store, secret, 'api')).ok
const state = async (id: Person['id']) => (await getIdentity(h.deps.store, id)).state
const disable = (id: Person['id'], choices?: ResponsibilityChoices, by = session) =>
  change((tx, request) => disableIdentity(tx, h.deps, by, request, id, 'left', choices))
const responsible = async (accountId: Person['id']) =>
  (
    await oauth.serviceAccountViews(h.deps.store, 'https://x.test', {
      identityId: accountId,
      limit: 1,
    })
  )[0]
const events = async (action: string, about: string) =>
  h.db.asSuperuser(async (c) =>
    (
      await c.query(
        `SELECT event::text AS e FROM audit.audit_events WHERE action = $1 AND event::text LIKE '%' || $2 || '%'`,
        [action, about],
      )
    ).rows.map((r) => JSON.parse(String(r.e)) as { actor: unknown; changes: unknown }),
  )

/** Starts `second` while `first` holds its locks, then lets `first` commit. */
async function race<T>(
  first: (tx: Tx, request: Request) => Promise<T>,
  second: () => Promise<unknown>,
) {
  let running: Promise<unknown> | undefined
  const result = await change(async (tx, request) => {
    const value = await first(tx, request)
    let settled = false
    running = second().then(
      () => undefined,
      (error: unknown) => error,
    )
    void running.then(() => {
      settled = true
    })
    // The second one waits for a lock of the first: it does not finish before the commit.
    for (let i = 0; i < 100 && !settled; i++) {
      const { rows } = await h.db.asSuperuser((c) =>
        c.query(
          `SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`,
        ),
      )
      if (rows.length > 0) break
      await new Promise((resolve) => setTimeout(resolve, 10))
    }
    expect(settled).toBe(false)
    return value
  })
  return { result, error: await running }
}

beforeAll(async () => {
  h = await harness('exdb_it_auth_responsible')
  a = accessHarness(h)
  owner = await enrollFirstOwner(h)
  session = await signIn(h, owner)
})
afterAll(async () => {
  await h?.db.drop()
})

describe('disabling a person who is responsible for service accounts', () => {
  it('refuses without a choice, counts everything and changes nothing', async () => {
    const lead = await person('admin')
    const first = await account(lead.session)
    const second = await account(lead.session)
    const k = await key(lead.session, first)
    const refusal = await refused(disable(lead.id))
    expect(refusal).toEqual({
      code: 'RESPONSIBILITIES_OPEN',
      details: {
        serviceAccounts: 2,
        credentials: 1,
        serviceAccountIds: [first, second],
        credentialIds: [k.keyId],
      },
    })
    // One choice of two is still a refusal, and nothing of it is carried out.
    const half = await refused(
      disable(lead.id, { serviceAccounts: [{ serviceAccountId: first, action: 'end' }] }),
    )
    expect(half).toMatchObject({ details: { serviceAccounts: 1, serviceAccountIds: [second] } })
    expect(await state(lead.id)).toBe('active')
    expect(await state(first)).toBe('active')
    expect(await works(k.secret)).toBe(true)
  })

  it('counts more accounts than any page holds', async () => {
    const lead = await person('admin')
    await h.db.asSuperuser((c) =>
      c.query(
        `WITH made AS (
           INSERT INTO auth.identities (identity_id, kind, state, display_name)
           SELECT 'idn_01MAHH14GFKN25CZVQTG' || lpad(g::text, 6, '0'), 'service', 'invited', 'bulk ' || g
             FROM generate_series(1, 230) g RETURNING identity_id)
         SELECT count(*) FROM made`,
      ),
    )
    await h.db.asSuperuser((c) =>
      c.query(`UPDATE auth.identities SET state = 'active' WHERE display_name LIKE 'bulk %'`),
    )
    await h.db.asSuperuser((c) =>
      c.query(
        `INSERT INTO oauth.service_accounts (identity_id, responsible_identity_id, created_by_identity_id, created_at)
         SELECT identity_id, $1, $1, now() FROM auth.identities WHERE display_name LIKE 'bulk %'`,
        [lead.id],
      ),
    )
    const refusal = await refused(disable(lead.id))
    expect(refusal).toMatchObject({ details: { serviceAccounts: 230 } })
    await disable(lead.id, { endEverything: true })
    expect((await readResponsibilities(h.deps.store, lead.id)).serviceAccounts).toEqual([])
  })

  it('ends one account, gives the other away and keeps a key on purpose, with a trail', async () => {
    const lead = await person('admin')
    const next = await person('admin')
    const ending = await account(lead.session)
    const staying = await account(lead.session, 'viewer')
    const endingKey = await key(lead.session, ending)
    const kept = await key(lead.session, staying)
    const dropped = await key(lead.session, staying)
    const others = await key(session, staying)
    const body: DisableIdentityRequest = {
      serviceAccounts: [
        { serviceAccountId: ending, action: 'end' },
        { serviceAccountId: staying, action: 'transfer', responsibleIdentityId: next.id },
      ],
    }
    // The key of the ending account needs no choice; both keys of the other one do.
    expect(await refused(disable(lead.id, body))).toMatchObject({
      code: 'RESPONSIBILITIES_OPEN',
      details: { serviceAccounts: 0, credentials: 2 },
    })
    expect((await responsible(staying))?.responsibleIdentityId).toBe(lead.id)
    await disable(lead.id, {
      ...body,
      credentials: [
        { id: kept.keyId, action: 'keep' },
        { id: dropped.keyId, action: 'end' },
      ],
    })
    expect(await state(lead.id)).toBe('disabled')
    expect(await state(ending)).toBe('disabled')
    expect(await works(endingKey.secret)).toBe(false)
    expect(await works(dropped.secret)).toBe(false)
    expect(await works(kept.secret)).toBe(true)
    expect(await works(others.secret)).toBe(true)
    expect(await responsible(staying)).toMatchObject({
      responsibleIdentityId: next.id,
      responsibleState: 'active',
      createdBy: lead.id,
    })

    const [given] = await events('service_account.responsible_changed', staying)
    expect(given).toMatchObject({
      actor: { identityId: session.identityId },
      changes: { serviceAccountId: staying, fromIdentityId: lead.id, toIdentityId: next.id },
    })
    expect(await events('service_account.credential_kept', kept.keyId)).toMatchObject([
      { changes: { kind: 'api_key', serviceAccountId: staying, setUpByIdentityId: lead.id } },
    ])
    expect(await events('service_account.credential_ended', dropped.keyId)).toHaveLength(1)
    expect(await events('service_account.ended', ending)).toHaveLength(1)
    const all = await h.db.asSuperuser(async (c) =>
      (await c.query('SELECT event::text AS e FROM audit.audit_events')).rows.map((r) => r.e),
    )
    for (const secret of [kept, dropped, others, endingKey]) {
      expect(all.join()).not.toContain(secret.secret)
    }
  })

  it('asks for a key or grant the person set up on an account of somebody else', async () => {
    const lead = await person('admin')
    const foreign = await account(session)
    const k = await key(lead.session, foreign)
    // The person registered the public keys; somebody else created the grant.
    const grant = await machineGrant(lead.session, session, foreign)
    const client = String((await responsible(foreign))?.client?.id) as OAuthClientId
    const refusal = await refused(disable(lead.id))
    expect(refusal).toMatchObject({
      details: { serviceAccounts: 0, credentials: 2, credentialIds: [client, k.keyId] },
    })
    await disable(lead.id, {
      credentials: [
        { id: k.keyId, action: 'end' },
        { id: client, action: 'end' },
      ],
    })
    expect(await works(k.secret)).toBe(false)
    expect(await state(foreign)).toBe('active')
    const [view] = await oauth.listGrantViews(h.deps.store, 'https://x.test', {
      grantId: grant,
      limit: 1,
    })
    expect(view?.state).toBe('revoked')
  })

  it('refuses a choice for something that is not theirs, or named twice', async () => {
    const lead = await person('admin')
    const own = await account(lead.session)
    const foreign = await account(session)
    const end = (serviceAccountId: Person['id']) => ({ serviceAccountId, action: 'end' as const })
    for (const serviceAccounts of [
      [end(own), end(foreign)],
      [end(own), end(own)],
    ]) {
      expect(await refused(disable(lead.id, { serviceAccounts }))).toMatchObject({
        code: 'VALIDATION_FAILED',
      })
    }
    const k = await key(session, foreign)
    expect(
      await refused(
        disable(lead.id, {
          serviceAccounts: [end(own)],
          credentials: [{ id: k.keyId, action: 'end' }],
        }),
      ),
    ).toMatchObject({ code: 'VALIDATION_FAILED' })
    expect(await state(foreign)).toBe('active')
  })

  it('accepts a choice for something that ended since the person looked', async () => {
    const lead = await person('admin')
    const own = await account(lead.session)
    await disable(own)
    await disable(lead.id, { serviceAccounts: [{ serviceAccountId: own, action: 'end' }] })
    expect(await state(lead.id)).toBe('disabled')
  })
})

describe('the new responsible person', () => {
  it('is another active person who holds what the account may do', async () => {
    const lead = await person('admin')
    const reader = await person('viewer')
    const gone = await person('admin')
    await disable(gone.id)
    const acc = await account(lead.session, 'operator')
    const give = (to: Person['id'], by = session) =>
      refused(
        disable(
          lead.id,
          {
            serviceAccounts: [
              { serviceAccountId: acc, action: 'transfer', responsibleIdentityId: to },
            ],
          },
          by,
        ),
      )
    // Nobody keeps an account they are losing, not even by disabling themselves.
    expect(await give(lead.id, lead.session)).toMatchObject({
      code: 'RESPONSIBLE_NOT_ELIGIBLE',
      details: { reason: 'same_person', serviceAccountId: acc },
    })
    expect(await give(gone.id)).toMatchObject({ details: { reason: 'not_active' } })
    expect(await give(acc)).toMatchObject({ details: { reason: 'not_active' } })
    const weak = await give(reader.id)
    expect(weak).toMatchObject({ details: { reason: 'missing_permissions' } })
    expect(weak).toMatchObject({
      details: { permissions: expect.arrayContaining(['migrations.apply', 'plans.approve']) },
    })
    expect(await state(lead.id)).toBe('active')
  })

  it('is named for one account, also when the former person is gone', async () => {
    const lead = await person('admin')
    const next = await person('admin')
    const acc = await account(lead.session)
    const k = await key(session, acc)
    // An installation from before this rule: the person was disabled, the account went on.
    await h.withoutGuards(async (c) => {
      await c.query(`UPDATE auth.identities SET state = 'disabled' WHERE identity_id = $1`, [
        lead.id,
      ])
    })
    await bindRole(h, a, session, acc, 'viewer')
    expect(await works(k.secret)).toBe(true)
    expect(await countAccountsLeftBehind(h.deps.store)).toBe(1)
    const missing = await oauth.serviceAccountViews(h.deps.store, 'https://x.test', {
      limit: 10,
      leftBehind: true,
    })
    expect(missing.map((v) => [v.id, v.responsibleState])).toEqual([[acc, 'disabled']])
    const flags = async () =>
      (await accessReview(h.deps.store, { reach: 'all', limit: 200 })).items.find(
        (i) => i.identity.id === acc,
      )?.flags
    expect(await flags()).toContain('no_responsible_person')

    const give = (to: Person['id']) =>
      change((tx, request) => changeResponsible(tx, h.deps, session, request, acc, to, undefined))
    expect(await refused(give(lead.id))).toMatchObject({ details: { reason: 'same_person' } })
    await give(next.id)
    expect(await countAccountsLeftBehind(h.deps.store)).toBe(0)
    expect(await flags()).not.toContain('no_responsible_person')
    expect(await works(k.secret)).toBe(true)
    // The first person stays on record; the next change starts from the second.
    await give(idn(owner.identityId))
    expect(await responsible(acc)).toMatchObject({
      responsibleIdentityId: owner.identityId,
      createdBy: lead.id,
    })
    expect(await events('service_account.responsible_changed', acc)).toHaveLength(2)
  })

  it('stays what the Control Store recorded: no row is changed or invented', async () => {
    const lead = await person('admin')
    const acc = await account(session)
    await change((tx, request) =>
      changeResponsible(tx, h.deps, session, request, acc, lead.id, undefined),
    )
    await expect(
      h.db.asSuperuser((c) =>
        c.query('UPDATE oauth.service_account_responsibles SET changed_at = now()'),
      ),
    ).rejects.toThrow()
    await expect(
      h.db.asRole('exdb_serve', (c) =>
        c.query(
          `INSERT INTO oauth.service_account_responsibles
                  (identity_id, previous_identity_id, responsible_identity_id, changed_by_identity_id, changed_at)
           VALUES ($1, $2, $3, $2, now())`,
          [acc, session.identityId, lead.id],
        ),
      ),
    ).rejects.toMatchObject({ code: 'EXO02' })
  })
})

describe('ending everything in one step', () => {
  it('ends the person, their sessions, accounts, keys and grants, and may be repeated', async () => {
    const lead = await person('admin')
    const own = await account(lead.session)
    const already = await account(lead.session)
    await disable(already)
    const foreign = await account(session)
    const ownKey = await key(lead.session, own)
    const expired = await key(lead.session, foreign)
    await h.withoutGuards(async (c) => {
      await c.query(
        `UPDATE oauth.api_keys SET created_at = created_at - interval '40 days', expires_at = expires_at - interval '40 days' WHERE key_id = $1`,
        [expired.keyId],
      )
    })
    const foreignKey = await key(lead.session, foreign)
    const untouched = await key(session, foreign)
    const grant = await machineGrant(lead.session, lead.session, foreign)
    await disable(lead.id, { endEverything: true })
    expect([await state(lead.id), await state(own), await state(foreign)]).toEqual([
      'disabled',
      'disabled',
      'active',
    ])
    expect(await works(ownKey.secret)).toBe(false)
    expect(await works(foreignKey.secret)).toBe(false)
    expect(await works(untouched.secret)).toBe(true)
    const left = await h.db.asSuperuser(
      async (c) =>
        (
          await c.query(
            `SELECT (SELECT count(*) FROM auth.web_sessions WHERE identity_id = $1 AND revoked_at IS NULL)::int AS sessions,
                    (SELECT count(*) FROM oauth.grants WHERE (identity_id = $1 OR grant_id = $2) AND state = 'active')::int AS grants`,
            [lead.id, grant],
          )
        ).rows[0],
    )
    expect(left).toEqual({ sessions: 0, grants: 0 })

    // Again: no refusal and no second trail; a plain disabling of a disabled person stays refused.
    await disable(lead.id, { endEverything: true })
    expect(await events('access.identity.disable', lead.id)).toHaveLength(1)
    expect(await refused(disable(lead.id))).toMatchObject({ code: 'IDENTITY_STATE_INVALID' })
  })
})

describe('the public keys of a client', () => {
  const clientOf = async (id: Person['id']) => (await responsible(id))?.client

  it('count without a grant, and a later grant never works for the person who left', async () => {
    const thief = await person('admin')
    const foreign = await account(session)
    const stolen = await pairOf(thief)
    await registerKeys(thief.session, foreign, stolen)
    const client = String((await clientOf(foreign))?.id)
    expect(await readResponsibilities(h.deps.store, thief.id)).toMatchObject({
      credentials: [{ id: client, kind: 'client_keys', expiresAt: null }],
    })
    expect(await refused(disable(thief.id))).toMatchObject({ code: 'RESPONSIBILITIES_OPEN' })
    await disable(thief.id, { endEverything: true })
    expect((await clientOf(foreign))?.state).toBe('disabled')
    expect(await refused(grantFor(session, foreign))).toMatchObject({ code: 'NOT_FOUND' })

    // New keys put the client to use again; the ended key stays out, also when it is sent again.
    const mine = await pairOf({ id: foreign, session })
    expect(await refused(replaceKeys(session, foreign, mine, stolen))).toMatchObject({
      code: 'VALIDATION_FAILED',
      details: { errors: [{ path: '/keys/1' }] },
    })
    await replaceKeys(session, foreign, mine)
    await grantFor(session, foreign)
    expect(await tokenWith(stolen, client)).toBeUndefined()
    expect(await tokenWith(mine, client)).toBeDefined()
  })

  it('stay with whoever registered them when somebody else rotates; only theirs end', async () => {
    const thief = await person('admin')
    const foreign = await account(session)
    const evil = await pairOf(thief)
    const good = await pairOf({ id: foreign, session })
    await registerKeys(thief.session, foreign, evil)
    await grantFor(session, foreign)
    // The same key under another name is still the same key.
    const renamed = { ...evil, jwk: { ...evil.jwk, kid: `k${++n}` } }
    await replaceKeys(session, foreign, renamed, good)
    const client = String((await clientOf(foreign))?.id)
    const token = String(await tokenWith(renamed, client))
    expect(await works(token)).toBe(true)
    expect((await readResponsibilities(h.deps.store, thief.id)).credentials).toHaveLength(1)

    await disable(thief.id, { endEverything: true })
    expect((await clientOf(foreign))?.state).toBe('active')
    expect(await works(token)).toBe(false)
    expect(await tokenWith(renamed, client)).toBeUndefined()
    const fresh = await tokenWith(good, client)
    expect(await works(String(fresh))).toBe(true)
    expect(await events('service_account.credential_ended', client)).toMatchObject([
      { changes: { kind: 'client_keys', setUpByIdentityId: thief.id } },
    ])
  })

  it('of somebody who left come back nowhere: not to a client in use, not on another account', async () => {
    const thief = await person('admin')
    const foreign = await account(session)
    const stolen = await pairOf(thief)
    const good = await pairOf({ id: foreign, session })
    await registerKeys(session, foreign, good)
    await replaceKeys(thief.session, foreign, good, stolen)
    await grantFor(session, foreign)
    await disable(thief.id, { endEverything: true })
    const client = await clientOf(foreign)
    expect(client?.state).toBe('active')
    const renamed = { ...stolen, jwk: { ...stolen.jwk, kid: `k${++n}` } }
    expect(await refused(replaceKeys(session, foreign, good, renamed))).toMatchObject({
      code: 'VALIDATION_FAILED',
      details: { errors: [{ path: '/keys/1' }] },
    })
    const other = await account(session)
    expect(await refused(registerKeys(session, other, renamed))).toMatchObject({
      code: 'VALIDATION_FAILED',
      details: { errors: [{ path: '/keys/0' }] },
    })
    expect(await tokenWith(good, String(client?.id))).toBeDefined()
    expect(await tokenWith(renamed, String(client?.id))).toBeUndefined()
  })

  it('count on every client that carries them, also where somebody else registered them', async () => {
    const thief = await person('admin')
    const first = await account(session)
    const second = await account(session)
    const shared = await pairOf(thief)
    await registerKeys(thief.session, first, shared)
    await registerKeys(session, second, shared)
    await grantFor(session, second)
    const clients = [String((await clientOf(first))?.id), String((await clientOf(second))?.id)]
    const open = await readResponsibilities(h.deps.store, thief.id)
    expect(open.credentials.map((c) => c.id).sort()).toEqual([...clients].sort())
    await disable(thief.id, {
      credentials: [
        { id: clients[0] as OAuthClientId, action: 'end' },
        { id: clients[1] as OAuthClientId, action: 'keep' },
      ],
    })
    expect((await clientOf(first))?.state).toBe('disabled')
    expect(await tokenWith(shared, String(clients[1]))).toBeDefined()
    // Kept while it is in use: it may stay in a rotation, and once it is out it does not come back.
    const fresh = await pairOf({ id: second, session })
    await replaceKeys(session, second, fresh, shared)
    expect(await tokenWith(shared, String(clients[1]))).toBeDefined()
    await replaceKeys(session, second, fresh)
    expect(await refused(replaceKeys(session, second, fresh, shared))).toMatchObject({
      code: 'VALIDATION_FAILED',
    })
    expect(await refused(replaceKeys(session, first, shared))).toMatchObject({
      code: 'VALIDATION_FAILED',
    })
  })

  it('left behind before this rule stay rotatable while they are undecided', async () => {
    const lead = await person('admin')
    const foreign = await account(session)
    const old = await pairOf(lead)
    await registerKeys(lead.session, foreign, old)
    await gone(lead.id)
    const fresh = await pairOf({ id: foreign, session })
    await replaceKeys(session, foreign, old, fresh)
    expect((await responsible(foreign))?.undecidedCredentialsOf).toEqual([lead.id])
    await replaceKeys(session, foreign, fresh)
    expect((await responsible(foreign))?.undecidedCredentialsOf).toEqual([])
    expect(await refused(replaceKeys(session, foreign, old, fresh))).toMatchObject({
      code: 'VALIDATION_FAILED',
    })
  })

  it('take the tokens issued to them along when they are rotated out', async () => {
    const thief = await person('admin')
    const foreign = await account(session)
    const good = await pairOf({ id: foreign, session })
    const evil = await pairOf(thief)
    await registerKeys(session, foreign, good)
    await replaceKeys(thief.session, foreign, good, evil)
    await grantFor(session, foreign)
    const client = String((await clientOf(foreign))?.id)
    const token = String(await tokenWith(evil, client))
    // Adding a key ends nothing.
    await replaceKeys(session, foreign, good, evil, await pairOf({ id: foreign, session }))
    expect(await works(token)).toBe(true)
    await replaceKeys(thief.session, foreign, good)
    expect(await works(token)).toBe(false)
    expect(await works(String(await tokenWith(good, client)))).toBe(true)
  })

  it('are known in every spelling of the same numbers, and registered in one only', async () => {
    const lead = await person('admin')
    const foreign = await account(session)
    const pair = await pairOf(lead)
    await registerKeys(lead.session, foreign, pair)
    // 32 bytes are 43 characters with two unused bits: another last character is the same number.
    const letters = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_'
    const last = letters.indexOf(pair.jwk.x.slice(-1))
    const x = `${pair.jwk.x.slice(0, -1)}${letters[last + 1]}`
    expect(Buffer.from(x, 'base64url')).toEqual(Buffer.from(pair.jwk.x, 'base64url'))
    const variant = { ...pair, jwk: { ...pair.jwk, x } }
    const padded = (v: string) =>
      Buffer.concat([Buffer.alloc(1), Buffer.from(v, 'base64url')]).toString('base64url')
    const long = {
      ...pair,
      jwk: { ...pair.jwk, x: padded(pair.jwk.x), y: padded(pair.jwk.y) },
    }
    for (const other of [variant, long]) {
      expect(await refused(replaceKeys(session, foreign, other))).toMatchObject({
        code: 'VALIDATION_FAILED',
      })
    }
    const hashes = await h.db.asSuperuser(
      async (c) =>
        (
          await c.query(
            `SELECT count(DISTINCT oauth.client_key_hash(v::jsonb))::int AS n FROM unnest($1::text[]) v`,
            [
              [
                JSON.stringify(pair.jwk),
                JSON.stringify(variant.jwk),
                JSON.stringify(long.jwk),
                // The mirrored point: its private key is made from the same one.
                JSON.stringify({ ...pair.jwk, y: (await pairOf(lead)).jwk.y }),
                JSON.stringify({ ...pair.jwk, x: `${padded(pair.jwk.x)}A` }),
                JSON.stringify({ ...pair.jwk, kid: 'other', alg: undefined }),
                JSON.stringify((await pairOf(lead)).jwk),
              ],
            ],
          )
        ).rows[0],
    )
    expect(hashes).toEqual({ n: 2 })
  })

  it('put a disabled client to use again in any order, and only on an account in use', async () => {
    const foreign = await account(session)
    const [p, q] = [await pairOf({ id: foreign, session }), await pairOf({ id: foreign, session })]
    await registerKeys(session, foreign, p, q)
    const client = await clientOf(foreign)
    if (client === undefined || client === null) throw new Error('no client')
    const by = oauth.sessionDecider(session)
    await change((tx) => oauth.disableClient(tx, h.deps, meta(), by, client.id, undefined))
    // A new name for a key the client has would be ignored, so it is refused.
    const renamed = { ...p, jwk: { ...p.jwk, kid: `k${++n}` } }
    expect(await refused(replaceKeys(session, foreign, q, renamed))).toMatchObject({
      code: 'VALIDATION_FAILED',
    })
    await replaceKeys(session, foreign, q, p)
    expect((await clientOf(foreign))?.state).toBe('active')
    await disable(foreign)
    expect(
      await refused(
        change((tx) =>
          oauth.approveClient(tx, h.deps, meta(), by, client.id, client.metadataFingerprint),
        ),
      ),
    ).toMatchObject({ code: 'IDENTITY_STATE_INVALID' })
  })

  it('go on when they are kept on purpose; a grant of the same person that ends with them is not called kept', async () => {
    const lead = await person('admin')
    const foreign = await account(session)
    const grant = await machineGrant(lead.session, lead.session, foreign)
    const client = String((await clientOf(foreign))?.id) as OAuthClientId
    await disable(lead.id, {
      credentials: [
        { id: client, action: 'keep' },
        { id: grant, action: 'keep' },
      ],
    })
    expect((await readResponsibilities(h.deps.store, lead.id)).credentials).toEqual([])
    expect((await responsible(foreign))?.undecidedCredentialsOf).toEqual([])
    await grantFor(session, foreign)

    const second = await person('admin')
    const other = await account(session)
    const ending = await machineGrant(second.session, second.session, other)
    const its = String((await clientOf(other))?.id) as OAuthClientId
    await disable(second.id, {
      credentials: [
        { id: its, action: 'end' },
        { id: ending, action: 'keep' },
      ],
    })
    expect(await events('service_account.credential_kept', ending)).toEqual([])
    expect(await events('service_account.credential_ended', ending)).toHaveLength(1)
  })
})

describe('what was kept on purpose', () => {
  it('ends on record too when only the client it depends on is ended later', async () => {
    const lead = await person('admin')
    const foreign = await account(session)
    const grant = await machineGrant(lead.session, lead.session, foreign)
    const client = String((await responsible(foreign))?.client?.id) as OAuthClientId
    await disable(lead.id, {
      credentials: [
        { id: client, action: 'keep' },
        { id: grant, action: 'keep' },
      ],
    })
    expect(await events('service_account.credential_ended', grant)).toEqual([])
    await disable(lead.id, { credentials: [{ id: client, action: 'end' }] })
    expect(await events('service_account.credential_ended', client)).toHaveLength(1)
    expect(await events('service_account.credential_ended', grant)).toHaveLength(1)
  })

  it('ends when everything is ended, or when its end is asked for, also later', async () => {
    for (const ask of ['everything', 'by name'] as const) {
      const lead = await person('admin')
      const foreign = await account(session)
      const k = await key(lead.session, foreign)
      const pair = await pairOf(lead)
      const good = await pairOf({ id: foreign, session })
      await registerKeys(session, foreign, good)
      await replaceKeys(lead.session, foreign, good, pair)
      await grantFor(session, foreign)
      const client = String((await responsible(foreign))?.client?.id) as OAuthClientId
      const each = (action: 'keep' | 'end') => ({
        credentials: [
          { id: k.keyId, action },
          { id: client, action },
        ],
      })
      await disable(lead.id, each('keep'))
      // Said again it changes nothing.
      await disable(lead.id, each('keep'))
      expect(await works(k.secret)).toBe(true)
      expect(await tokenWith(pair, client)).toBeDefined()
      await disable(lead.id, ask === 'everything' ? { endEverything: true } : each('end'))
      expect(await works(k.secret)).toBe(false)
      expect(await tokenWith(pair, client)).toBeUndefined()
      expect(await tokenWith(good, client)).toBeDefined()
      expect(await events('service_account.credential_kept', k.keyId)).toHaveLength(1)
      expect(await events('service_account.credential_ended', k.keyId)).toHaveLength(1)
      // The earlier decision does not bring the key back.
      expect(await refused(replaceKeys(session, foreign, good, pair))).toMatchObject({
        code: 'VALIDATION_FAILED',
      })
    }
  })

  it('does not bring a key back that is out of use: rotated out, or its client or account ended', async () => {
    for (const how of ['rotated', 'client', 'account'] as const) {
      const lead = await person('admin')
      const next = await person('admin')
      const foreign = await account(session)
      const pair = await pairOf(lead)
      const good = await pairOf({ id: foreign, session })
      await registerKeys(lead.session, foreign, pair)
      const client = (await responsible(foreign))?.client
      if (client === undefined || client === null) throw new Error('no client')
      await disable(lead.id, { credentials: [{ id: client.id, action: 'keep' }] })
      const by = oauth.sessionDecider(session)
      if (how === 'rotated') await replaceKeys(session, foreign, good)
      if (how === 'client') {
        await change((tx) => oauth.disableClient(tx, h.deps, meta(), by, client.id, undefined))
      }
      if (how === 'account') {
        await gone(lead.id, 'active')
        await change((tx, request) =>
          changeResponsible(tx, h.deps, session, request, foreign, lead.id, undefined),
        )
      }
      await disable(lead.id, { endEverything: true })
      if (how === 'account') {
        await change((tx, request) =>
          changeResponsible(tx, h.deps, session, request, foreign, next.id, undefined),
        )
        await gone(foreign, 'active')
      }
      expect(await refused(replaceKeys(session, foreign, good, pair)), how).toMatchObject({
        code: 'VALIDATION_FAILED',
      })
      if (how !== 'rotated') {
        expect(
          await refused(
            change((tx) =>
              oauth.approveClient(tx, h.deps, meta(), by, client.id, client.metadataFingerprint),
            ),
          ),
          how,
        ).toMatchObject({ code: 'RESPONSIBILITIES_OPEN', details: { credentialIds: [client.id] } })
      }
      await replaceKeys(session, foreign, good)
      await grantFor(session, foreign)
      expect(await tokenWith(good, client.id)).toBeDefined()
      expect(await tokenWith(pair, client.id)).toBeUndefined()
    }
  })

  it('is asked about again when the person came back and leaves a second time', async () => {
    const lead = await person('admin')
    const foreign = await account(session)
    const k = await key(lead.session, foreign)
    await disable(lead.id, { credentials: [{ id: k.keyId, action: 'keep' }] })
    await gone(lead.id, 'active')
    expect(await refused(disable(lead.id))).toMatchObject({ code: 'RESPONSIBILITIES_OPEN' })
  })
})

describe('somebody who left before all this was asked', () => {
  it('is counted with their keys until each is decided, and is not erased before', async () => {
    const lead = await person('admin')
    const foreign = await account(session)
    const k = await key(lead.session, foreign)
    await registerKeys(lead.session, foreign, await pairOf(lead))
    const before = await countAccountsLeftBehind(h.deps.store)
    await gone(lead.id)
    expect(await countAccountsLeftBehind(h.deps.store)).toBe(before + 1)
    expect((await responsible(foreign))?.undecidedCredentialsOf).toEqual([lead.id])
    // The next grant would work for them too.
    expect(await refused(grantFor(session, foreign))).toMatchObject({
      code: 'RESPONSIBILITIES_OPEN',
    })
    const plan = () =>
      h.deps.store.transaction('test.plan', (tx) =>
        planIdentityChange(tx, a.context, session, 'access.identity.erase', lead.id),
      )
    expect(await refused(plan())).toMatchObject({ details: { credentials: 2 } })
    const client = String((await responsible(foreign))?.client?.id) as OAuthClientId
    await disable(lead.id, {
      credentials: [
        { id: k.keyId, action: 'keep' },
        { id: client, action: 'end' },
      ],
    })
    expect(await countAccountsLeftBehind(h.deps.store)).toBe(before)
    expect(await works(k.secret)).toBe(true)
    await plan()
  })
})

describe('enabling a service account', () => {
  it('needs somebody who answers for it, at planning and at execution', async () => {
    const lead = await person('admin')
    const next = await person('admin')
    const acc = await account(lead.session)
    await disable(acc)
    const plan = () =>
      h.deps.store.transaction('test.plan', (tx) =>
        planIdentityChange(tx, a.context, session, 'access.identity.enable', acc),
      )
    const planned = await plan()
    const kind = a.kinds.get('access.identity.enable')
    // Accepted while the person was there; they leave before the worker comes to it.
    const accepted = await apply(h, a, session, planned)
    if (accepted.status !== 'accepted') throw new Error('the plan was not accepted')
    await disable(lead.id)
    expect(await refused(plan())).toMatchObject({
      code: 'RESPONSIBLE_NOT_ELIGIBLE',
      details: { reason: 'not_active' },
    })
    expect(await kind?.checkBindings?.(planned)).toEqual([
      { binding: 'responsiblePerson', expected: 'active', actual: 'not_active' },
    ])
    const operation = await work(h, a, accepted.operation.operationId)
    expect(operation.state).toBe('failed')
    expect(await state(acc)).toBe('disabled')
    await change((tx, request) =>
      changeResponsible(tx, h.deps, session, request, acc, next.id, undefined),
    )
    expect(await kind?.checkBindings?.(planned)).toEqual([])
    await plan()
  })
})

describe('at the same moment', () => {
  it('counts a client key registered while the person is being disabled', async () => {
    const lead = await person('admin')
    const foreign = await account(session)
    const pair = await pairOf(lead)
    const { error } = await race(
      (tx, request) =>
        oauth.registerServiceClient(tx, h.deps, lead.session, request, foreign, [pair.jwk]),
      () => disable(lead.id),
    )
    expect(error).toMatchObject({ code: 'RESPONSIBILITIES_OPEN', details: { credentials: 1 } })
  })

  it('counts a key and an account made while the person is being disabled', async () => {
    const lead = await person('admin')
    const foreign = await account(session)
    const made = await race(
      (tx, request) => oauth.createApiKey(tx, h.deps, lead.session, request, foreign, authority),
      () => disable(lead.id),
    )
    expect(made.error).toMatchObject({ code: 'RESPONSIBILITIES_OPEN' })
    const other = await race(
      (tx, request) =>
        oauth.createServiceAccount(tx, h.deps, session, request, {
          displayName: 'late',
          responsibleIdentityId: lead.id,
        }),
      () => disable(lead.id, { credentials: [{ id: made.result.keyId, action: 'end' }] }),
    )
    expect(other.error).toMatchObject({
      code: 'RESPONSIBILITIES_OPEN',
      details: { serviceAccounts: 1, credentials: 0 },
    })
  })

  it('refuses a key, an account and a transfer that arrive during the disabling', async () => {
    for (const late of ['key', 'account', 'transfer'] as const) {
      const lead = await person('admin')
      const foreign = await account(session)
      const { error } = await race(
        (tx, request) => disableIdentity(tx, h.deps, session, request, lead.id, undefined),
        () =>
          late === 'key'
            ? key(lead.session, foreign)
            : late === 'account'
              ? account(lead.session)
              : change((tx, request) =>
                  changeResponsible(tx, h.deps, session, request, foreign, lead.id, undefined),
                ),
      )
      expect(error, late).toMatchObject({
        code: late === 'transfer' ? 'RESPONSIBLE_NOT_ELIGIBLE' : 'IDENTITY_STATE_INVALID',
      })
      expect((await readResponsibilities(h.deps.store, lead.id)).credentials).toEqual([])
    }
  })
})

describe('what is put to use while its person leaves', () => {
  it('is ended or refused: a client that is approved again with their key', async () => {
    const lead = await person('admin')
    const foreign = await account(session)
    await registerKeys(lead.session, foreign, await pairOf(lead))
    const client = (await responsible(foreign))?.client
    if (client === undefined || client === null) throw new Error('no client')
    const by = oauth.sessionDecider(session)
    await change((tx) => oauth.disableClient(tx, h.deps, meta(), by, client.id, undefined))
    const approve = (tx: Tx) =>
      oauth.approveClient(tx, h.deps, meta(), by, client.id, client.metadataFingerprint)
    const late = await race(
      (tx, request) => disableIdentity(tx, h.deps, session, request, lead.id, undefined),
      () => change(approve),
    )
    expect(late.error).toMatchObject({ code: 'RESPONSIBILITIES_OPEN' })
    expect((await responsible(foreign))?.client?.state).toBe('disabled')

    // The other way round the disabling waits for the approval and asks about the key.
    await h.withoutGuards(async (c) => {
      await c.query(`UPDATE auth.identities SET state = 'active' WHERE identity_id = $1`, [lead.id])
    })
    const early = await race(approve, () => disable(lead.id))
    expect(early.error).toMatchObject({ code: 'RESPONSIBILITIES_OPEN' })
  })

  it('stays disabled: an account whose person changes to somebody who leaves', async () => {
    const lead = await person('admin')
    const next = await person('admin')
    const acc = await account(lead.session)
    await disable(acc)
    const planned = await h.deps.store.transaction('test.plan', (tx) =>
      planIdentityChange(tx, a.context, session, 'access.identity.enable', acc),
    )
    const accepted = await apply(h, a, session, planned)
    if (accepted.status !== 'accepted') throw new Error('the plan was not accepted')
    const { error } = await race(
      async (tx, request) => {
        await changeResponsible(tx, h.deps, session, request, acc, next.id, undefined)
        await tx.query(
          'test.leave',
          `UPDATE auth.identities SET state = 'disabled' WHERE identity_id = $1`,
          [next.id],
        )
      },
      () => work(h, a, accepted.operation.operationId),
    )
    expect(error).toBeUndefined()
    expect(await state(acc)).toBe('disabled')
  })

  /** `tx`, stopping once after a statement of this class until `during` is done. */
  const stopAfter = (tx: Tx, queryClass: string, during: () => Promise<void>): Tx => {
    let stopped = false
    return {
      query: async (name, sql, params) => {
        const result = await tx.query(name, sql, params)
        if (name === queryClass && !stopped) {
          stopped = true
          await during()
        }
        return result
      },
      savepoint: (fn) => tx.savepoint(fn),
      executeScript: (name, script) => tx.executeScript(name, script),
    }
  }
  const waitsForALock = async () => {
    for (let i = 0; i < 300; i++) {
      const { rows } = await h.db.asSuperuser((c) =>
        c.query(
          `SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`,
        ),
      )
      if (rows.length > 0) return
      await new Promise((resolve) => setTimeout(resolve, 10))
    }
    throw new Error('nothing waits for a lock')
  }

  // Without one order of locks each of these ends in a deadlock, and the end of everything is undone.
  it.each(['oauth.client_credentials.client', 'oauth.grant.read'])(
    'an end of everything waits for a token that is being issued (after %s)',
    async (queryClass) => {
      const lead = await person('admin')
      const own = await account(lead.session)
      const pair = await pairOf({ id: own, session })
      await registerKeys(session, own, pair)
      await grantFor(session, own)
      const client = String((await responsible(own))?.client?.id)
      let ending: Promise<unknown> | undefined
      const token = await tokenWith(pair, client, (tx) =>
        stopAfter(tx, queryClass, async () => {
          ending = refused(disable(lead.id, { endEverything: true }))
          await waitsForALock()
        }),
      )
      expect(await ending).toBeUndefined()
      expect(await works(String(token))).toBe(false)
      expect(await tokenWith(pair, client)).toBeUndefined()
    },
  )

  it('keys that end wait for a token whose assertion is being recorded', async () => {
    const lead = await person('admin')
    const next = await person('admin')
    const own = await account(lead.session)
    const pair = await pairOf(lead)
    await registerKeys(lead.session, own, pair)
    await grantFor(session, own)
    const client = String((await responsible(own))?.client?.id) as OAuthClientId
    let leaving: Promise<unknown> | undefined
    const token = await tokenWith(pair, client, (tx) =>
      stopAfter(tx, 'oauth.assertion.identity', async () => {
        leaving = refused(
          disable(lead.id, {
            serviceAccounts: [
              { serviceAccountId: own, action: 'transfer', responsibleIdentityId: next.id },
            ],
            credentials: [{ id: client, action: 'end' }],
          }),
        )
        await waitsForALock()
      }),
    )
    expect(await leaving).toBeUndefined()
    expect(await works(String(token))).toBe(false)
  })

  it('an end of everything waits for a client that somebody else disables', async () => {
    const lead = await person('admin')
    const own = await account(lead.session)
    await registerKeys(session, own, await pairOf({ id: own, session }))
    await grantFor(session, own)
    const client = String((await responsible(own))?.client?.id) as OAuthClientId
    let ending: Promise<unknown> | undefined
    await change((tx) =>
      oauth.disableClient(
        stopAfter(tx, 'oauth.client.read', async () => {
          ending = refused(disable(lead.id, { endEverything: true }))
          await waitsForALock()
        }),
        h.deps,
        meta(),
        oauth.sessionDecider(session),
        client,
        undefined,
      ),
    )
    expect(await ending).toBeUndefined()
    expect(await state(own)).toBe('disabled')
  })

  it('an end of everything waits for a grant that somebody else ends', async () => {
    const lead = await person('admin')
    const foreign = await account(session)
    const good = await pairOf({ id: foreign, session })
    const pair = await pairOf(lead)
    await registerKeys(session, foreign, good)
    await replaceKeys(lead.session, foreign, good, pair)
    const grant = await grantFor(lead.session, foreign)
    const client = String((await responsible(foreign))?.client?.id)
    const token = await tokenWith(good, client)
    let ending: Promise<unknown> | undefined
    await change(async (tx) => {
      await oauth.holdEndingPerson(tx, session.identityId)
      await oauth.readGrant(tx, grant, { forUpdate: true })
      ending = refused(disable(lead.id, { endEverything: true }))
      await waitsForALock()
      await oauth.revokeGrant(tx, grant, 'administrator', session.identityId)
    })
    expect(await ending).toBeUndefined()
    expect(await works(String(token))).toBe(false)
    expect(await state(lead.id)).toBe('disabled')
  })

  it('an end of everything waits for a key that the person themselves is ending', async () => {
    const lead = await person('admin')
    const k = await key(lead.session, await account(session))
    let ending: Promise<unknown> | undefined
    await change((tx, request) =>
      oauth.revokeApiKey(
        stopAfter(tx, 'oauth.responsible.hold_ending', async () => {
          ending = refused(disable(lead.id, { endEverything: true }))
          await waitsForALock()
        }),
        h.deps,
        lead.session,
        request,
        k.keyId,
        undefined,
      ),
    )
    expect(await ending).toBeUndefined()
    expect(await state(lead.id)).toBe('disabled')
  })

  it('an end of everything waits for a key that somebody else ends', async () => {
    const lead = await person('admin')
    const next = await person('admin')
    const own = await account(lead.session)
    const foreign = await account(session)
    const k = await key(lead.session, foreign)
    let leaving: Promise<unknown> | undefined
    await change((tx, request) =>
      oauth.revokeApiKey(
        stopAfter(tx, 'oauth.api_key.revoke', async () => {
          leaving = refused(
            disable(lead.id, {
              serviceAccounts: [
                { serviceAccountId: own, action: 'transfer', responsibleIdentityId: next.id },
              ],
              credentials: [{ id: k.keyId, action: 'end' }],
            }),
          )
          await waitsForALock()
        }),
        h.deps,
        session,
        request,
        k.keyId,
        undefined,
      ),
    )
    expect(await leaving).toBeUndefined()
    expect(await state(lead.id)).toBe('disabled')
    // One end, on record once and under the name of whoever made it.
    expect(await events('api_key.revoked', k.keyId)).toHaveLength(1)
    expect(await events('service_account.credential_ended', k.keyId)).toEqual([])
  })
})

describe('giving an account away while its former person is disabled', () => {
  it('never waits in a ring: both finish, one after the other', async () => {
    for (let round = 0; round < 8; round++) {
      const lead = await person('admin')
      const next = await person('admin')
      const accounts = [await account(lead.session), await account(lead.session)]
      const results = await Promise.all([
        ...accounts.map((acc) =>
          refused(
            change((tx, request) =>
              changeResponsible(tx, h.deps, session, request, acc, next.id, undefined),
            ),
          ),
        ),
        refused(disable(lead.id, { endEverything: true })),
      ])
      // Whoever comes second sees the change of the first; no lock error reaches anybody.
      expect(results).toEqual([undefined, undefined, undefined])
      expect(await state(lead.id)).toBe('disabled')
    }
  })
})

describe('erasing a person', () => {
  const plan = (id: Person['id']) =>
    h.deps.store.transaction('test.plan', (tx) =>
      planIdentityChange(tx, a.context, session, 'access.identity.erase', id),
    )

  /** The accepted operation of a plan and a lease on it, for a kind that is run without the driver. */
  async function leased(planned: PlanRecord): Promise<ExecutionContext> {
    const applied = await apply(h, a, session, planned)
    if (applied.status !== 'accepted') throw new Error(applied.error.code)
    const { operationId } = applied.operation
    const leaseOwner = newId('prc', Date.now())
    await h.withoutGuards(async (c) => {
      await c.query(
        `UPDATE operations.operations
            SET lease_owner = $2, lease_expires_at = clock_timestamp() + interval '1 minute'
          WHERE operation_id = $1`,
        [operationId, leaseOwner],
      )
    })
    return { plan: planned, operationId, leaseOwner, signal: new AbortController().signal }
  }

  it('is refused at planning and again at execution while something is open', async () => {
    const lead = await person('admin')
    const foreign = await account(session)
    const planned = await plan(lead.id)
    const kind = a.kinds.get('access.identity.erase')
    const check = () => kind?.checkBindings?.(planned)
    expect(await check()).toEqual([])
    const ctx = await leased(planned)

    // A key set up after planning stops it, and so does an account given to the person.
    const k = await key(lead.session, foreign)
    const open = [{ binding: 'responsibilities', expected: 'none', actual: 'open' }]
    expect(await check()).toEqual(open)
    expect(await refused(plan(lead.id))).toMatchObject({
      code: 'RESPONSIBILITIES_OPEN',
      details: { serviceAccounts: 0, credentials: 1 },
    })
    const epochs = () =>
      h.db.asSuperuser(
        async (c) =>
          (
            await c.query(
              `SELECT i.session_epoch, (SELECT epoch FROM breakglass.signout_epochs e
                                         WHERE e.identity_id = i.identity_id) AS signout
                 FROM auth.identities i WHERE i.identity_id = $1`,
              [lead.id],
            )
          ).rows[0],
      )
    const before = await epochs()
    expect(await kind?.execute(ctx)).toBe('not_applied')
    expect(await state(lead.id)).toBe('active')
    // A refused erasure leaves the person as they were: nobody is signed out by it.
    expect(await epochs()).toEqual(before)

    // A key kept on purpose at the disabling no longer stands in the way.
    await disable(lead.id, { credentials: [{ id: k.keyId, action: 'keep' }] })
    expect(await check()).toEqual([])
    await plan(lead.id)
    expect(await works(k.secret)).toBe(true)
  })

  it('needs another person for an account of somebody who is disabled already', async () => {
    const lead = await person('admin')
    const acc = await account(lead.session)
    await h.withoutGuards(async (c) => {
      await c.query(`UPDATE auth.identities SET state = 'disabled' WHERE identity_id = $1`, [
        lead.id,
      ])
    })
    expect(await refused(plan(lead.id))).toMatchObject({ details: { serviceAccounts: 1 } })
    await change((tx, request) =>
      changeResponsible(tx, h.deps, session, request, acc, session.identityId, undefined),
    )
    await plan(lead.id)
  })
})

describe('a Control Store without the bundle', () => {
  const later = (rename: 'away' | 'back') =>
    h.db.asSuperuser(async (c) => {
      for (const [kind, name] of [
        ['VIEW', 'current_responsibles'],
        ['VIEW', 'live_service_credentials'],
        ['TABLE', 'service_account_responsibles'],
        ['TABLE', 'client_key_holders'],
        ['TABLE', 'kept_credentials'],
      ]) {
        const [from, to] = rename === 'away' ? [name, `${name}_later`] : [`${name}_later`, name]
        await c.query(`ALTER ${kind} oauth.${from} RENAME TO ${to}`)
      }
      await c.query(
        `ALTER TABLE oauth.clients ${rename === 'away' ? 'DISABLE' : 'ENABLE'} TRIGGER clients_record_key_holders`,
      )
    })

  it('reads the first person, ends what is asked and refuses what it cannot record', async () => {
    const lead = await person('admin')
    const next = await person('admin')
    const acc = await account(lead.session)
    const foreign = await account(session)
    const left = await person('admin')
    await account(left.session)
    await later('away')
    try {
      const before = await countAccountsLeftBehind(h.deps.store)
      await gone(left.id)
      expect(await countAccountsLeftBehind(h.deps.store)).toBe(before + 1)
      const k = await key(lead.session, foreign)
      await registerKeys(lead.session, foreign, await pairOf(lead))
      await grantFor(session, foreign)
      const client = String((await responsible(foreign))?.client?.id) as OAuthClientId
      expect(await responsible(acc)).toMatchObject({ responsibleIdentityId: lead.id })
      expect(await refused(disable(lead.id))).toMatchObject({
        details: { serviceAccounts: 1, credentials: 2 },
      })
      const accounts = (action: 'end' | 'transfer') => ({
        serviceAccounts: [
          action === 'end'
            ? { serviceAccountId: acc, action }
            : { serviceAccountId: acc, action, responsibleIdentityId: next.id },
        ],
      })
      const credentials = (action: 'end' | 'keep') => ({
        credentials: [
          { id: k.keyId, action },
          { id: client, action: 'end' as const },
        ],
      })
      for (const choices of [
        { ...accounts('transfer'), ...credentials('end') },
        { ...accounts('end'), ...credentials('keep') },
      ]) {
        expect(await refused(disable(lead.id, choices))).toMatchObject({
          code: 'CONTROL_PLANE_DEGRADED',
        })
      }
      expect(await state(lead.id)).toBe('active')
      expect(await works(k.secret)).toBe(true)
      expect((await accessReview(h.deps.store, { reach: 'all', limit: 5 })).items).toHaveLength(5)
      const kind = a.kinds.get('access.identity.erase')
      const erase = { body: { content: { identityId: lead.id } } }
      expect(await kind?.checkBindings?.(erase as never)).toHaveLength(1)
      await disable(lead.id, { endEverything: true })
      expect(await state(acc)).toBe('disabled')
      expect(await works(k.secret)).toBe(false)
      expect((await responsible(foreign))?.client?.state).toBe('disabled')
    } finally {
      await later('back')
    }
  })
})
