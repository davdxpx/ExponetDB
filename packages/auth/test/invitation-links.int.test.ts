import type { BuiltInRoleId } from '@exponetdb/contracts'
import type { PlanRecord } from '@exponetdb/operations'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import {
  auditRequest,
  disableIdentity,
  enrollment,
  inviteIdentity,
  isAuthError,
  planRoleBindingCreate,
  planRoleBindingDelete,
  reissueInvitation,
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
import {
  enrollFirstOwner,
  enrollThroughLink,
  enrollUpToCompletion,
  errorCode,
  type Harness,
  harness,
  meta,
  tokenOf,
} from './support/flows.ts'

/**
 * An invitation link and the roles of the invited person, against PostgreSQL 17
 * (identity.md §9): a link works only while whoever issued it holds every
 * permission of those roles, at every step of the enrollment. A role planned
 * before the person had set themselves up is not written afterwards.
 */
let h: Harness
let a: AccessHarness
let owner: SessionContext
let admin: SessionContext

beforeAll(async () => {
  h = await harness('exdb_it_auth_links')
  a = accessHarness(h)
  owner = await signIn(h, await enrollFirstOwner(h))
  const person = await invitePerson(h, owner, 'admin@example.test')
  await bindRole(h, a, owner, person.identityId, 'admin')
  admin = await signIn(h, person)
})

afterAll(async () => {
  await h?.db.drop()
})

async function invite(by: SessionContext, email: string): Promise<{ id: string; link: string }> {
  const request = await auditRequest(h.deps.keys, meta())
  const invited = await h.deps.store.transaction('test.invite', (tx) =>
    inviteIdentity(tx, h.deps, by, request, { email }),
  )
  return { id: invited.identity.id, link: invited.link }
}

async function reissue(by: SessionContext, id: string): Promise<string> {
  const request = await auditRequest(h.deps.keys, meta())
  const issued = await h.deps.store.transaction('test.reissue', (tx) =>
    reissueInvitation(tx, h.deps, by, request, idn(id)),
  )
  return issued.link
}

async function give(id: string, roleId: BuiltInRoleId): Promise<void> {
  expect(await bindRole(h, a, owner, id, roleId)).toMatchObject({ state: 'succeeded' })
}

async function row(id: string): Promise<{ state: string; active_factors: number }> {
  return h.db.asSuperuser(
    async (c) =>
      (
        await c.query(
          `SELECT i.state, (SELECT count(*)::int FROM auth.factors f
                             WHERE f.identity_id = i.identity_id AND f.state = 'active') AS active_factors
             FROM auth.identities i WHERE i.identity_id = $1`,
          [id],
        )
      ).rows[0],
  )
}

const refusedBy = (by: SessionContext, id: string): Promise<unknown> =>
  reissue(by, id).then(
    () => undefined,
    (error: unknown) => (isAuthError(error) ? error.code : String(error)),
  )

/** Waits until another connection waits for a lock this one holds. */
async function someoneWaitsFor(
  c: Parameters<Parameters<Harness['db']['asSuperuser']>[0]>[0],
): Promise<void> {
  await expect
    .poll(
      async () =>
        (
          await c.query(
            `SELECT count(*)::int AS n FROM pg_stat_activity
              WHERE datname = current_database() AND pg_backend_pid() = ANY (pg_blocking_pids(pid))`,
          )
        ).rows[0].n,
    )
    .toBe(1)
}

const planOwner = (id: string): Promise<PlanRecord> =>
  h.deps.store.transaction('test.plan', (tx) =>
    planRoleBindingCreate(tx, a.context, owner, {
      identityId: idn(id),
      roleId: 'owner',
      scope: { kind: 'global' },
    }),
  )

const rolesOf = (id: string): Promise<number> =>
  h.db.asSuperuser(
    async (c) =>
      (
        await c.query('SELECT count(*)::int AS n FROM auth.role_bindings WHERE identity_id = $1', [
          id,
        ])
      ).rows[0].n,
  )

describe('an invitation link and the roles of the invited person', () => {
  it('goes on working after a role its issuer holds in full', async () => {
    const person = await invite(admin, 'viewer@example.test')
    await give(person.id, 'viewer')
    await enrollThroughLink(h, person.link, 'viewer@example.test')
    expect(await row(person.id)).toMatchObject({ state: 'active' })
  })

  it('is issued anew only by somebody who holds every permission of those roles', async () => {
    const person = await invite(owner, 'second@example.test')
    await give(person.id, 'owner')
    expect(await refusedBy(admin, person.id)).toBe('PERMISSION_DENIED')
    // The refusal changed nothing: the link of the owner is still the one that works.
    await enrollThroughLink(h, person.link, 'second@example.test')
    expect(await row(person.id)).toMatchObject({ state: 'active' })
  })

  it('stops working when the person gets a role its issuer does not hold in full', async () => {
    const person = await invite(admin, 'third@example.test')
    await give(person.id, 'owner')
    expect(errorCode(await enrollment.redeem(h.deps, meta(), tokenOf(person.link)))).toBe(
      'LINK_INVALID',
    )
    expect(await row(person.id)).toEqual({ state: 'invited', active_factors: 0 })
    await enrollThroughLink(h, await reissue(owner, person.id), 'third@example.test')
    expect(await row(person.id)).toMatchObject({ state: 'active' })
  })

  it('ends an enrollment that is under way when the person gets such a role', async () => {
    const person = await invite(admin, 'fourth@example.test')
    const { handle } = await enrollUpToCompletion(h, person.link)
    await give(person.id, 'owner')
    expect(errorCode(await enrollment.passkeyOptions(h.deps, handle))).toBe('LINK_INVALID')
    expect(errorCode(await enrollment.complete(h.deps, meta(), handle))).toBe('LINK_INVALID')
    expect(await row(person.id)).toEqual({ state: 'invited', active_factors: 0 })
  })

  it('judges the roles again after waiting for a role that is being written', async () => {
    const person = await invite(admin, 'fifth@example.test')
    const { handle } = await enrollUpToCompletion(h, person.link)
    const outcome = await h.db.asSuperuser(async (c) => {
      await c.query('BEGIN')
      await c.query('SELECT 1 FROM auth.identities WHERE identity_id = $1 FOR UPDATE', [person.id])
      const completing = enrollment.complete(h.deps, meta(), handle)
      await someoneWaitsFor(c)
      await c.query(
        `INSERT INTO auth.role_bindings (binding_id, identity_id, role_id, scope_kind, state, origin,
                                         created_by_operation_id, created_at)
         SELECT 'rlb_' || right($1, 26), $1, 'owner', 'global', 'active', 'operation',
                created_by_operation_id, clock_timestamp()
           FROM auth.role_bindings WHERE origin = 'operation' LIMIT 1`,
        [person.id],
      )
      await c.query('COMMIT')
      return completing
    })
    expect(errorCode(outcome)).toBe('LINK_INVALID')
    expect(await row(person.id)).toEqual({ state: 'invited', active_factors: 0 })
  })

  it('stops working when its issuer loses the roles that carried it, and not without need', async () => {
    const helper = await invitePerson(h, owner, 'helper@example.test')
    await give(helper.identityId, 'admin')
    const session = await signIn(h, helper)
    const withRole = await invite(session, 'sixth@example.test')
    const without = await invite(session, 'seventh@example.test')
    await give(withRole.id, 'viewer')
    const bindingId = await h.db.asSuperuser(
      async (c) =>
        (
          await c.query('SELECT binding_id FROM auth.role_bindings WHERE identity_id = $1', [
            helper.identityId,
          ])
        ).rows[0].binding_id,
    )
    const plan = await h.deps.store.transaction('test.plan', (tx) =>
      planRoleBindingDelete(tx, a.context, owner, bindingId),
    )
    const applied = await apply(h, a, owner, plan)
    if (applied.status !== 'accepted') throw new Error('refused')
    await work(h, a, applied.operation.operationId)
    expect(errorCode(await enrollment.redeem(h.deps, meta(), tokenOf(withRole.link)))).toBe(
      'LINK_INVALID',
    )
    await enrollThroughLink(h, without.link, 'seventh@example.test')
    expect(await row(without.id)).toMatchObject({ state: 'active' })
  })

  it('stops working when its issuer is disabled', async () => {
    const helper = await invitePerson(h, owner, 'leaver@example.test')
    await give(helper.identityId, 'admin')
    const person = await invite(await signIn(h, helper), 'eleventh@example.test')
    await give(person.id, 'viewer')
    const request = await auditRequest(h.deps.keys, meta())
    await h.deps.store.transaction('test.disable', (tx) =>
      disableIdentity(tx, h.deps, owner, request, idn(helper.identityId), undefined),
    )
    // Their role is still recorded; it is the disabled person who holds nothing any more.
    expect(await rolesOf(helper.identityId)).toBe(1)
    expect(errorCode(await enrollment.redeem(h.deps, meta(), tokenOf(person.link)))).toBe(
      'LINK_INVALID',
    )
    expect(await row(person.id)).toEqual({ state: 'invited', active_factors: 0 })
  })
})

/** The code an operation ended with, from its last event. */
const endedWith = (operationId: string): Promise<string | null> =>
  h.db.asSuperuser(
    async (c) =>
      (
        await c.query(
          `SELECT detail ->> 'errorCode' AS code FROM operations.operation_events
            WHERE operation_id = $1 AND to_state = 'failed'`,
          [operationId],
        )
      ).rows[0]?.code ?? null,
  )

describe('a role planned for a person who was only invited', () => {
  it('needs a new plan once they have set themselves up, before the apply and after it', async () => {
    const before = await invite(admin, 'eighth@example.test')
    const early = await planOwner(before.id)
    await enrollThroughLink(h, before.link, 'eighth@example.test')
    expect(await apply(h, a, owner, early)).toMatchObject({
      status: 'refused',
      error: { code: 'PLAN_STALE' },
    })

    const after = await invite(admin, 'ninth@example.test')
    const applied = await apply(h, a, owner, await planOwner(after.id))
    if (applied.status !== 'accepted') throw new Error('refused')
    await enrollThroughLink(h, after.link, 'ninth@example.test')
    expect(await work(h, a, applied.operation.operationId)).toMatchObject({
      state: 'failed',
    })
    expect(await endedWith(applied.operation.operationId)).toBe('PLAN_STALE')
    expect([await rolesOf(before.id), await rolesOf(after.id)]).toEqual([0, 0])

    await give(after.id, 'owner')
    expect(await rolesOf(after.id)).toBe(1)
  })

  it('is not written when they set themselves up while the worker waits to write it', async () => {
    const person = await invite(admin, 'tenth@example.test')
    const applied = await apply(h, a, owner, await planOwner(person.id))
    if (applied.status !== 'accepted') throw new Error('refused')
    const operation = await h.db.asSuperuser(async (c) => {
      await c.query('BEGIN')
      await c.query(`UPDATE auth.identities SET state = 'active' WHERE identity_id = $1`, [
        person.id,
      ])
      const working = work(h, a, applied.operation.operationId)
      await someoneWaitsFor(c)
      await c.query('COMMIT')
      return working
    })
    expect(operation).toMatchObject({
      state: 'failed',
      applyOutcome: 'not_applied',
    })
    expect(await endedWith(applied.operation.operationId)).toBe('PLAN_STALE')
    expect(await rolesOf(person.id)).toBe(0)
  })
})
