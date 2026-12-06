import { verifyAuditChain } from '@exponetdb/audit'
import { expectOk, newId, parseId } from '@exponetdb/kernel'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import {
  expireRoleBindings,
  isAuthError,
  listRoleBindings,
  loadGrants,
  me,
  planRoleBindingCreate,
  planRoleBindingDelete,
  type SessionContext,
} from '../src/index.ts'
import {
  type AccessHarness,
  accessHarness,
  apply,
  idn,
  invitePerson,
  signIn,
  work,
} from './support/access.ts'
import { type Enrolled, enrollFirstOwner, type Harness, harness } from './support/flows.ts'

/**
 * Time-bound role bindings (maturation F-2, authorization.md §3.1) against
 * PostgreSQL 17: an end set at creation on the database clock, ignored by
 * authority the instant it passes, marked and audited by the worker's sweep,
 * guarded by the Control Store; and the server-enforced incident preset.
 */
let h: Harness
let a: AccessHarness
let owner: Enrolled
let ownerSession: SessionContext
let dev: Enrolled
let ops: Enrolled

beforeAll(async () => {
  h = await harness('exdb_it_auth_binding_expiry')
  a = accessHarness(h)
  owner = await enrollFirstOwner(h)
  ownerSession = await signIn(h, owner)
  dev = await invitePerson(h, ownerSession, 'dev@example.test')
  ops = await invitePerson(h, ownerSession, 'ops@example.test')
})

afterAll(async () => {
  await h?.db.drop()
})

const TARGET = expectOk(parseId('tgt', newId('tgt', Date.now())), 'target id')

async function caught(promise: Promise<unknown>): Promise<string | undefined> {
  try {
    await promise
    return undefined
  } catch (error) {
    return isAuthError(error) ? error.code : String(error)
  }
}

const plan = (input: Parameters<typeof planRoleBindingCreate>[3]) =>
  h.deps.store.transaction('test.plan', (tx) =>
    planRoleBindingCreate(tx, a.context, ownerSession, input),
  )

async function grant(input: Parameters<typeof planRoleBindingCreate>[3]) {
  const p = await plan(input)
  const applied = await apply(h, a, ownerSession, p)
  if (applied.status !== 'accepted') throw new Error(`refused: ${applied.error.code}`)
  return { plan: p, operation: await work(h, a, applied.operation.operationId) }
}

/** Moves a binding's creation and end into the past (test setup; triggers off in this session only). */
async function lapse(bindingId: string): Promise<void> {
  await h.db.asSuperuser(async (c) => {
    await c.query('SET session_replication_role = replica')
    await c.query(
      `UPDATE auth.role_bindings SET created_at = clock_timestamp() - interval '2 hours',
              expires_at = clock_timestamp() - interval '1 hour' WHERE binding_id = $1`,
      [bindingId],
    )
    await c.query('SET session_replication_role = DEFAULT')
  })
}

async function row(bindingId: string) {
  return h.db.asSuperuser(
    async (c) =>
      (
        await c.query(
          'SELECT state, revoke_reason, expires_at IS NOT NULL AS has_end FROM auth.role_bindings WHERE binding_id = $1',
          [bindingId],
        )
      ).rows[0],
  )
}

describe('time-bound role bindings', () => {
  it('a binding planned with an end carries it in the plan, the row and the audit event', async () => {
    const { plan: p, operation } = await grant({
      identityId: idn(dev.identityId),
      roleId: 'viewer',
      scope: { kind: 'global' },
      validForMinutes: 60,
    })
    expect(operation).toMatchObject({ state: 'succeeded', verificationOutcome: 'passed' })
    const content = p.body['content'] as Record<string, unknown>
    expect(content['expiresAt']).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.000000Z$/)
    const minutes = (Date.parse(String(content['expiresAt'])) - Date.now()) / 60_000
    expect(minutes).toBeGreaterThan(55)
    expect(minutes).toBeLessThanOrEqual(61)
    expect((p.body['analysis'] as Record<string, unknown>)['expiresAt']).toBe(content['expiresAt'])
    const bindings = await listRoleBindings(h.deps.store, { identityId: idn(dev.identityId) })
    expect(bindings).toEqual([
      expect.objectContaining({
        roleId: 'viewer',
        state: 'active',
        expiresAt: content['expiresAt'],
        endReason: null,
      }),
    ])
    const grants = await loadGrants(h.deps.store, idn(dev.identityId))
    expect(grants.some((g) => g.permission === 'targets.read')).toBe(true)
    const audit = await h.db.asSuperuser(
      async (c) =>
        (
          await c.query(
            `SELECT event::jsonb->'changes'->>'expiresAt' AS ends FROM audit.audit_events
              WHERE action = 'access.role_binding.create' ORDER BY seq DESC LIMIT 1`,
          )
        ).rows[0],
    )
    expect(audit).toEqual({ ends: content['expiresAt'] })
  })

  it('a lapsed binding grants nothing at once, reads as expired, and the sweep marks and audits it', async () => {
    const [binding] = await listRoleBindings(h.deps.store, { identityId: idn(dev.identityId) })
    if (binding === undefined) throw new Error('no binding')
    await lapse(binding.id)
    // Before the sweep: no authority, the view says expired.
    expect(await loadGrants(h.deps.store, idn(dev.identityId))).toEqual([])
    expect(await listRoleBindings(h.deps.store, { identityId: idn(dev.identityId) })).toEqual([])
    const all = await listRoleBindings(h.deps.store, {
      identityId: idn(dev.identityId),
      includeRevoked: true,
    })
    expect(all).toEqual([
      expect.objectContaining({ id: binding.id, state: 'revoked', endReason: 'expired' }),
    ])
    expect(all[0]?.revokedAt).toBe(all[0]?.expiresAt)
    expect(await row(binding.id)).toMatchObject({ state: 'active' })

    // Round 2 (UXT-3 N-4, UXT-4 N2): the person reads that their access ended, and when.
    const own = await me(h.deps.store, await signIn(h, dev))
    expect(own.bindings).toEqual([])
    expect(own.recentlyEnded).toEqual([
      expect.objectContaining({ id: binding.id, state: 'revoked', endReason: 'expired' }),
    ])
    expect(own.recentlyEnded?.[0]?.revokedAt).toBe(own.recentlyEnded?.[0]?.expiresAt)
    expect(await expireRoleBindings(a.worker, h.clock)).toBe(1)
    expect(await row(binding.id)).toEqual({
      state: 'revoked',
      revoke_reason: 'expired',
      has_end: true,
    })
    expect(await expireRoleBindings(a.worker, h.clock)).toBe(0)
    const events = await h.db.asSuperuser(
      async (c) =>
        (
          await c.query(
            `SELECT event::jsonb AS e FROM audit.audit_events WHERE action = 'access.role_binding.expired'`,
          )
        ).rows,
    )
    expect(events).toHaveLength(1)
    expect(events[0]?.e).toMatchObject({
      actor: { kind: 'system', label: 'system:worker' },
      changes: { bindingId: binding.id, identityId: dev.identityId, roleId: 'viewer' },
    })
    expect(events[0]?.e.changes.identityLabel).toMatch(/^human #\d+$/)
    expect((await verifyAuditChain(h.deps.store)).ok).toBe(true)
  })

  it('the sweep locks the identity before the binding, so a path that locked the identity first never deadlocks with it (REV-BG N-5, N-7)', async () => {
    const { plan: p } = await grant({
      identityId: idn(ops.identityId),
      roleId: 'viewer',
      scope: { kind: 'global' },
      validForMinutes: 60,
    })
    const bindingId = (p.body['content'] as Record<string, unknown>)['bindingId'] as string
    await lapse(bindingId)
    let sweep: Promise<number> | undefined
    await h.db.asSuperuser(async (c) => {
      await c.query('BEGIN')
      // An erase, a binding removal or an activation in flight holds the identity first ...
      await c.query('SELECT 1 FROM auth.identities WHERE identity_id = $1 FOR SHARE', [
        ops.identityId,
      ])
      // ... the sweep starts meanwhile and must wait at the identity, before the binding (it
      // marked the binding first and its revision trigger then wanted the identity: 40P01) ...
      sweep = expireRoleBindings(a.worker, h.clock)
      await new Promise((resolve) => setTimeout(resolve, 500))
      // ... and the first path then reaches the binding.
      await c.query('SELECT 1 FROM auth.role_bindings WHERE binding_id = $1 FOR UPDATE', [
        bindingId,
      ])
      await c.query('COMMIT')
    })
    await expect(sweep).resolves.toBeGreaterThanOrEqual(1)
    expect(await row(bindingId)).toMatchObject({ state: 'revoked', revoke_reason: 'expired' })
  })

  it('a lapsed binding does not block a new grant of the same role and scope', async () => {
    const first = await grant({
      identityId: idn(ops.identityId),
      roleId: 'operator',
      scope: { kind: 'target', targetId: TARGET },
      validForMinutes: 30,
    })
    const firstId = (first.plan.body['content'] as Record<string, string>)['bindingId'] ?? ''
    await lapse(firstId)
    // Planning sees no live binding; applying marks the lapsed one expired (audited) first.
    const second = await grant({
      identityId: idn(ops.identityId),
      roleId: 'operator',
      scope: { kind: 'target', targetId: TARGET },
      validForMinutes: 30,
    })
    expect(second.operation).toMatchObject({ state: 'succeeded' })
    expect(await row(firstId)).toMatchObject({ state: 'revoked', revoke_reason: 'expired' })
    const expired = await h.db.asSuperuser(
      async (c) =>
        (
          await c.query(
            `SELECT event::jsonb->'subject' AS s FROM audit.audit_events
              WHERE action = 'access.role_binding.expired' AND event::jsonb->'changes'->>'bindingId' = $1`,
            [firstId],
          )
        ).rows,
    )
    expect(expired).toEqual([{ s: { targetId: TARGET } }])
  })

  it('the owner role never ends; the bounds of an end are enforced', async () => {
    expect(
      await caught(
        plan({
          identityId: idn(dev.identityId),
          roleId: 'owner',
          scope: { kind: 'global' },
          validForMinutes: 60,
        }),
      ),
    ).toBe('VALIDATION_FAILED')
    for (const minutes of [0, 14, 15, 29, 365 * 24 * 60 + 1]) {
      expect(
        await caught(
          plan({
            identityId: idn(dev.identityId),
            roleId: 'viewer',
            scope: { kind: 'global' },
            validForMinutes: minutes,
          }),
        ),
      ).toBe('VALIDATION_FAILED')
    }
  })

  it('the incident preset is one target, an incident role, at most 24 hours and a reason', async () => {
    const base = {
      identityId: idn(dev.identityId),
      roleId: 'developer' as const,
      scope: { kind: 'target' as const, targetId: TARGET },
      validForMinutes: 240,
      purpose: 'incident' as const,
      reason: 'INC-42: read the failing rows',
    }
    const ok = await plan(base)
    expect(ok.body['content']).toMatchObject({
      purpose: 'incident',
      reason: 'INC-42: read the failing rows',
    })
    const refusals = [
      { ...base, scope: { kind: 'global' as const } },
      { ...base, roleId: 'admin' as const },
      { ...base, validForMinutes: 24 * 60 + 1 },
      { ...base, validForMinutes: undefined },
      { ...base, reason: '   ' },
      // REV-ACC R-5: format characters alone are no reason.
      { ...base, reason: '\u200B\u200D\u2060 \u200E' },
      // REV-ACC R-12: Hangul fillers render blank.
      { ...base, reason: '\u3164\u115F \uFFA0\u1160' },
      { ...base, reason: undefined },
    ]
    for (const input of refusals) {
      expect(await caught(plan(input))).toBe('VALIDATION_FAILED')
    }
  })

  it('the Control Store keeps the end fixed and admits an expiry mark only after it', async () => {
    const { plan: p } = await grant({
      identityId: idn(dev.identityId),
      roleId: 'auditor',
      scope: { kind: 'global' },
      validForMinutes: 120,
    })
    const bindingId = (p.body['content'] as Record<string, string>)['bindingId'] ?? ''
    const early = await h.db.asRole('exdb_worker', (c) =>
      c
        .query(
          `UPDATE auth.role_bindings SET state = 'revoked', revoked_at = now(), revoke_reason = 'expired' WHERE binding_id = $1`,
          [bindingId],
        )
        .then(
          () => 'updated',
          (e: { code?: string }) => e.code,
        ),
    )
    expect(early).toBe('EXU06')
    const moved = await h.db.asRole('exdb_worker', (c) =>
      c
        .query(
          `UPDATE auth.role_bindings SET expires_at = now() + interval '1 day' WHERE binding_id = $1`,
          [bindingId],
        )
        .then(
          () => 'updated',
          (e: { code?: string }) => e.code,
        ),
    )
    expect(moved).toBe('42501')
    const owner = await h.db.asRole('exdb_worker', (c) =>
      c
        .query(
          `INSERT INTO auth.role_bindings (binding_id, identity_id, role_id, scope_kind, state, origin,
                                           created_by_operation_id, created_at, expires_at)
           SELECT $1, $2, 'owner', 'global', 'active', 'operation', created_by_operation_id, now(),
                  now() + interval '1 hour'
             FROM auth.role_bindings WHERE binding_id = $3`,
          [newId('rlb', Date.now()), dev.identityId, bindingId],
        )
        .then(
          () => 'inserted',
          (e: { code?: string }) => e.code,
        ),
    )
    expect(owner).toBe('23514')
    expect(await row(bindingId)).toMatchObject({ state: 'active', revoke_reason: null })
  })

  it('removing a binding names the person who applied, the worker as executor, and who lost what where', async () => {
    const [binding] = await listRoleBindings(h.deps.store, { identityId: idn(ops.identityId) })
    if (binding === undefined) throw new Error('no binding')
    const p = await h.deps.store.transaction('test.plan', (tx) =>
      planRoleBindingDelete(tx, a.context, ownerSession, binding.id),
    )
    const applied = await apply(h, a, ownerSession, p)
    if (applied.status !== 'accepted') throw new Error('refused')
    expect(await work(h, a, applied.operation.operationId)).toMatchObject({ state: 'succeeded' })
    const [event] = await h.db.asSuperuser(
      async (c) =>
        (
          await c.query(
            `SELECT event::jsonb AS e FROM audit.audit_events WHERE action = 'access.role_binding.delete'`,
          )
        ).rows,
    )
    expect(event?.e).toMatchObject({
      actor: { kind: 'human', identityId: owner.identityId, label: 'human #1' },
      subject: { targetId: TARGET },
      changes: {
        executor: 'system:worker',
        bindingId: binding.id,
        identityId: ops.identityId,
        roleId: 'operator',
        scopeKind: 'target',
        scopeId: TARGET,
      },
    })
    expect(event?.e.changes.expiresAt).toMatch(/Z$/)
  })

  it('lists only the access that ended in the last 7 days, bounded in SQL (REV-ACC R-18)', async () => {
    const { plan: p } = await grant({
      identityId: idn(ops.identityId),
      roleId: 'viewer',
      scope: { kind: 'global' },
      validForMinutes: 60,
    })
    const old = (p.body['content'] as Record<string, string>)['bindingId'] ?? ''
    await h.db.asSuperuser(async (c) => {
      await c.query('SET session_replication_role = replica')
      await c.query(
        `UPDATE auth.role_bindings SET created_at = clock_timestamp() - interval '9 days',
                expires_at = clock_timestamp() - interval '8 days' WHERE binding_id = $1`,
        [old],
      )
      await c.query('SET session_replication_role = DEFAULT')
    })
    const view = await me(h.deps.store, await signIn(h, ops))
    expect(view.recentlyEnded?.map((b) => b.id)).not.toContain(old)
    // The removal of the earlier target binding (6 days ago at most) is still listed.
    expect(view.recentlyEnded?.length ?? 0).toBeGreaterThan(0)
  })
})
