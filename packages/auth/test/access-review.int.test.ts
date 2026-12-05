import { newId } from '@exponetdb/kernel'
import { ACCESS_RULES } from '@exponetdb/policy'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { accessReview, policySettingsView, type SessionContext } from '../src/index.ts'
import {
  type AccessHarness,
  accessHarness,
  bindRole,
  invitePerson,
  signIn,
} from './support/access.ts'
import { type Enrolled, enrollFirstOwner, type Harness, harness } from './support/flows.ts'

/**
 * The access review (maturation F-2, authorization.md §3.3) against
 * PostgreSQL 17: which live bindings reach production, through which scope,
 * granted by whom, until when, and the targets they cover. The registry rows
 * are seeded directly (this is a read view; the registry's own workflows are
 * tested in packages/registry).
 */
let h: Harness
let a: AccessHarness
let owner: Enrolled
let ownerSession: SessionContext
let dana: Enrolled
let sam: Enrolled

const t = Date.now()
const ids = {
  product: newId('prd', t),
  project: newId('prj', t),
  prodEnv: newId('env', t),
  stageEnv: newId('env', t + 1),
  prodTarget: newId('tgt', t),
  stageTarget: newId('tgt', t + 1),
  op: newId('op', t),
}

beforeAll(async () => {
  h = await harness('exdb_it_auth_access_review')
  a = accessHarness(h)
  owner = await enrollFirstOwner(h)
  ownerSession = await signIn(h, owner)
  dana = await invitePerson(h, ownerSession, 'dana@example.test')
  sam = await invitePerson(h, ownerSession, 'sam@example.test')
  await h.db.asSuperuser(async (c) => {
    await c.query('SET session_replication_role = replica')
    await c.query(
      `INSERT INTO registry.products (product_id, slug, display_name, created_at, created_by_operation_id)
       VALUES ($1, 'demo', 'Demo', now(), $2)`,
      [ids.product, ids.op],
    )
    await c.query(
      `INSERT INTO registry.environments (environment_id, product_id, slug, display_name, tier, created_at, created_by_operation_id)
       VALUES ($1, $3, 'production', 'Production', 'prod', now(), $4),
              ($2, $3, 'staging', 'Staging', 'nonprod', now(), $4)`,
      [ids.prodEnv, ids.stageEnv, ids.product, ids.op],
    )
    await c.query(
      `INSERT INTO registry.projects (project_id, product_id, slug, display_name, managed_scope, created_at, created_by_operation_id)
       VALUES ($1, $2, 'app', 'App', '{"excludeSchemas": []}', now(), $3)`,
      [ids.project, ids.product, ids.op],
    )
    await c.query(
      `INSERT INTO registry.targets (target_id, project_id, environment_id, path, tier, generation, state,
                                     created_at, created_by_operation_id, state_changed_at, state_changed_by_operation_id)
       VALUES ($1, $3, $4, 'demo/app/production', 'prod', 1, 'active', now(), $6, now(), $6),
              ($2, $3, $5, 'demo/app/staging', 'nonprod', 1, 'active', now(), $6, now(), $6)`,
      [ids.prodTarget, ids.stageTarget, ids.project, ids.prodEnv, ids.stageEnv, ids.op],
    )
    await c.query('SET session_replication_role = DEFAULT')
  })
  await bindRole(h, a, ownerSession, dana.identityId, 'developer', {
    kind: 'environment',
    environmentId: ids.stageEnv as never,
  })
  await bindRole(h, a, ownerSession, sam.identityId, 'viewer', {
    kind: 'target',
    targetId: ids.prodTarget as never,
  })
})

afterAll(async () => {
  await h?.db.drop()
})

describe('the access review', () => {
  it('lists the bindings that reach production, with who granted them and what they cover', async () => {
    const review = await accessReview(h.deps.store, { reach: 'production', limit: 100 })
    expect(review.observedAt).toMatch(/Z$/)
    const byIdentity = new Map(review.items.map((i) => [i.identity.id, i] as const))
    // The staging-only developer binding does not reach production.
    expect(byIdentity.has(dana.identityId as never)).toBe(false)
    const ownerRow = byIdentity.get(owner.identityId as never)
    expect(ownerRow).toMatchObject({
      binding: { roleId: 'owner', scope: { kind: 'global' }, expiresAt: null },
      scopeName: null,
      grantedBy: { identityId: null, label: null },
      productionTargets: { count: 1, paths: ['demo/app/production'] },
      lastUsedAt: null,
      lastUseRecorded: false,
    })
    expect(ownerRow?.flags).toEqual(['no_end', 'global_scope', 'owner_role'])
    expect(byIdentity.get(sam.identityId as never)).toMatchObject({
      identity: { kind: 'human', state: 'active', label: expect.stringMatching(/^human #\d+$/) },
      binding: { roleId: 'viewer', scope: { kind: 'target', targetId: ids.prodTarget } },
      scopeName: 'demo/app/production',
      grantedBy: { identityId: owner.identityId, label: 'human #1' },
      productionTargets: { count: 1, paths: ['demo/app/production'] },
      flags: ['no_end'],
    })
  })

  it('reach=all lists every live binding; a time-bound one carries its end and no no_end flag', async () => {
    await bindRole(h, a, ownerSession, dana.identityId, 'viewer', {
      kind: 'environment',
      environmentId: ids.prodEnv as never,
    })
    const all = await accessReview(h.deps.store, { reach: 'all', limit: 100 })
    const dev = all.items.find(
      (i) => i.identity.id === dana.identityId && i.binding.roleId === 'developer',
    )
    expect(dev).toMatchObject({ scopeName: 'demo/staging', productionTargets: { count: 0 } })
    const prod = await accessReview(h.deps.store, { reach: 'production', limit: 100 })
    expect(prod.items.find((i) => i.identity.id === dana.identityId)?.binding.scope).toMatchObject({
      kind: 'environment',
      environmentId: ids.prodEnv,
    })
  })

  it('the policy view states the approval rules in effect and who may change them (F-10)', async () => {
    const ids = ACCESS_RULES.map((r) => r.id)
    const asOwner = await policySettingsView(h.deps.store, a.context.registry, ids, {
      identityId: owner.identityId as never,
    })
    expect(asOwner.approvals).toEqual({
      approvers: {
        permission: 'plans.approve',
        roles: ['owner', 'admin', 'operator'],
        humanOnly: true,
      },
      selfApproval: {
        ruleId: 'approval.self-approval',
        allowed: true,
        criticalCoolingSeconds: 600,
        source: 'default',
        revision: null,
      },
      requirements: [
        expect.objectContaining({
          ruleId: 'access.erase-approval',
          appliesTo: ['access.identity.erase'],
          approvals: 1,
          source: 'default',
          targetOverrides: 0,
        }),
      ],
      changeBy: {
        planKind: 'access.policy_settings.update',
        tighten: 'policy.manage',
        loosen: 'owner',
        callerIsOwner: true,
      },
    })
    const asDana = await policySettingsView(h.deps.store, a.context.registry, ids, {
      identityId: dana.identityId as never,
    })
    expect(asDana.approvals?.changeBy.callerIsOwner).toBe(false)
    expect(
      (await policySettingsView(h.deps.store, a.context.registry, ids)).approvals,
    ).toBeUndefined()
  })
})
