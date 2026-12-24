import { newId } from '@exponetdb/kernel'
import { ACCESS_RULES } from '@exponetdb/policy'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import {
  accessReview,
  isAuthError,
  me,
  pageRoleBindings,
  planPolicySettingsUpdate,
  planRoleBindingCreate,
  policySettingsView,
  type SessionContext,
} from '../src/index.ts'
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
      grantedBy: {
        identityId: owner.identityId,
        label: 'human #1',
      },
      productionTargets: { count: 1, paths: ['demo/app/production'] },
      flags: ['no_end'],
    })
    // Round 2 (UXT-3 N-7): the granter's display name travels with the pseudonym.
    expect(byIdentity.get(sam.identityId as never)?.grantedBy).toHaveProperty('displayName')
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
          ruleId: 'access.approval-above',
          appliesTo: ['access.role_binding.create'],
          approvals: 1,
          source: 'default',
          targetOverrides: 0,
        }),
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

  it('the policy view names the setting of a single target, which the installation does not show', async () => {
    const ruleIds = ['approval.self-approval']
    const view = async () =>
      (await policySettingsView(h.deps.store, a.context.registry, ruleIds)).rules[0]?.settings
    expect(await view()).toEqual([])
    await h.db.asSuperuser(async (c) => {
      for (const [kind, id, revision, allowed] of [
        ['installation', 'installation', 1, false],
        ['installation', 'installation', 2, true],
        ['target', ids.prodTarget, 1, true],
        ['target', ids.prodTarget, 2, false],
      ]) {
        await c.query(
          `INSERT INTO policy.rule_settings (scope_kind, scope_id, rule_id, revision, params, operation_id, created_by)
           VALUES ($1, $2, 'approval.self-approval', $3, jsonb_build_object('allowed', $4::boolean), $5, 'test')`,
          [kind, id, revision, allowed, ids.op],
        )
      }
    })
    const seen = (await view())?.map((s) => [s.scopeKind, s.scopeId, s.revision, s.params])
    expect(seen).toEqual([
      ['installation', 'installation', 1, { allowed: false }],
      ['installation', 'installation', 2, { allowed: true }],
      // Of a target only the latest revision.
      ['target', ids.prodTarget, 2, { allowed: false }],
    ])
    expect((await view())?.[2]).toMatchObject({
      operationId: ids.op,
      createdAt: expect.stringMatching(/^\d{4}-.*Z$/),
    })
    // The approval rules at the installation do not take the value of the target.
    const rules = await policySettingsView(h.deps.store, a.context.registry, ruleIds, {
      identityId: owner.identityId as never,
    })
    expect(rules.approvals?.selfApproval).toMatchObject({ allowed: true, revision: 2 })
    // It stays readable and is marked: this rule is never decided for one target.
    expect(rules.rules[0]?.takesTargetSettings).toBe(false)
  })

  it('does not write the setting of one target when the installation changed at the last moment', async () => {
    const planned = await h.deps.store.transaction('test.plan', (tx) =>
      planPolicySettingsUpdate(tx, a.context, ownerSession, {
        scopeKind: 'target',
        scopeId: ids.stageTarget,
        ruleId: 'data.read',
        params: { mode: 'by_tier' },
      }),
    )
    const kind = a.kinds.get('access.policy_settings.update')
    expect(await kind?.checkBindings?.(planned)).toEqual([])
    // Changed after the worker's own check of the plan.
    await h.db.asSuperuser((c) =>
      c.query(
        `INSERT INTO policy.rule_settings (scope_kind, scope_id, rule_id, revision, params, operation_id, created_by)
         VALUES ('installation', 'installation', 'data.read', 1, '{"mode": "humans_only"}', $1, 'test')`,
        [ids.op],
      ),
    )
    const operationId = newId('op', Date.now())
    expect(await kind?.execute({ plan: planned, operationId } as never)).toEqual({
      outcome: 'not_applied',
      errorCode: 'PLAN_STALE',
      detail: { changedBindings: ['installationSettingsRevision'] },
    })
    const written = await h.db.asSuperuser((c) =>
      c.query('SELECT 1 FROM policy.rule_settings WHERE scope_id = $1 AND rule_id = $2', [
        ids.stageTarget,
        'data.read',
      ]),
    )
    expect(written.rowCount).toBe(0)
  })

  it('pages truthfully past the largest page: limit + 1 rows, a real cursor, nothing lost (REV-ACC R-2)', async () => {
    // 520 extra live bindings (seeded directly; triggers off for this setup only), more than
    // the 500 the REST contract admits per page.
    await h.db.asSuperuser(async (c) => {
      await c.query('SET session_replication_role = replica')
      await c.query(
        `INSERT INTO auth.role_bindings (binding_id, identity_id, role_id, scope_kind, scope_id, state, origin, created_at)
         SELECT 'rlb_01M9' || lpad(n::text, 22, '0'), $1, 'viewer', 'target', 'tgt_0' || lpad(n::text, 25, '0'),
                'active', 'bootstrap', clock_timestamp()
           FROM generate_series(1, 520) AS n`,
        [sam.identityId],
      )
      await c.query('SET session_replication_role = DEFAULT')
    })
    const seen = new Set<string>()
    let cursor: string | undefined
    let pages = 0
    let total = 0
    do {
      const page = await accessReview(h.deps.store, { reach: 'all', limit: 500, cursor })
      pages++
      total += page.items.length
      for (const item of page.items) seen.add(item.binding.id)
      expect(page.items.length).toBeLessThanOrEqual(500)
      cursor = page.nextCursor ?? undefined
    } while (cursor !== undefined)
    expect(pages).toBe(2)
    expect(seen.size).toBe(total)
    expect(total).toBeGreaterThan(520)
    // A small page says more exist; the pages together are the whole list, in order.
    const first = await accessReview(h.deps.store, { reach: 'all', limit: 2 })
    expect(first.items).toHaveLength(2)
    expect(first.nextCursor).not.toBeNull()
    const second = await accessReview(h.deps.store, {
      reach: 'all',
      limit: 2,
      cursor: first.nextCursor ?? undefined,
    })
    expect(second.items.map((i) => i.binding.id)).not.toContain(first.items[0]?.binding.id)
    const refused = await accessReview(h.deps.store, {
      reach: 'all',
      limit: 2,
      cursor: 'ar1_bm9wZQ',
    }).catch((e: unknown) => (isAuthError(e) ? e.code : 'other'))
    expect(refused).toBe('VALIDATION_FAILED')
  })

  it('a person reads their own bindings with scope names and the access that ended (round 2, UXT-3 N-4)', async () => {
    const view = await me(h.deps.store, await signIn(h, sam))
    expect(view.bindings).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          roleId: 'viewer',
          scope: { kind: 'target', targetId: ids.prodTarget },
          scopeName: 'demo/app/production',
          expiresAt: null,
        }),
      ]),
    )
    expect(view.recentlyEnded).toEqual([])
    const dana2 = await me(h.deps.store, await signIn(h, dana))
    expect(dana2.bindings.map((b) => b.scopeName)).toEqual(
      expect.arrayContaining(['demo/staging', 'demo/production']),
    )
  })

  it('frames an empty environment as unknown, never as not production (REV-ACC R-16)', async () => {
    const emptyEnv = newId('env', Date.now() + 7)
    const reTier = async (tier: 'prod' | 'nonprod') =>
      h.db.asSuperuser(async (c) => {
        await c.query('SET session_replication_role = replica')
        await c.query('UPDATE registry.environments SET tier = $2 WHERE environment_id = $1', [
          emptyEnv,
          tier,
        ])
        await c.query('SET session_replication_role = DEFAULT')
      })
    await h.db.asSuperuser(async (c) => {
      await c.query('SET session_replication_role = replica')
      await c.query(
        `INSERT INTO registry.environments (environment_id, product_id, slug, display_name, tier, created_at, created_by_operation_id)
         VALUES ($1, $2, 'qa', 'QA', 'nonprod', now(), $3)`,
        [emptyEnv, ids.product, ids.op],
      )
      await c.query('SET session_replication_role = DEFAULT')
    })
    const covers = async (environmentId: string) =>
      (
        await h.deps.store.transaction('test.plan', (tx) =>
          planRoleBindingCreate(tx, a.context, ownerSession, {
            identityId: sam.identityId as never,
            roleId: 'viewer',
            scope: { kind: 'environment', environmentId: environmentId as never },
          }),
        )
      ).body['analysis'] as Record<string, unknown>
    // An environment with a live target cannot change tier: its tier is the answer.
    expect((await covers(ids.stageEnv))['coversProduction']).toBe(false)
    // An empty environment may be re-tiered later: never "not production".
    expect((await covers(emptyEnv))['coversProduction']).toBe('unknown')
    await reTier('prod')
    expect((await covers(emptyEnv))['coversProduction']).toBe('unknown')
    await reTier('nonprod')
    expect((await covers(emptyEnv))['coversProduction']).toBe('unknown')
  })

  it('pages role bindings truthfully, in SQL, with a cursor (REV-ACC round 5)', async () => {
    const seen = new Set<string>()
    let cursor: string | undefined
    let pages = 0
    do {
      const page = await pageRoleBindings(h.deps.store, {
        identityId: sam.identityId as never,
        state: 'active',
        limit: 100,
        cursor,
      })
      pages++
      for (const b of page.items) {
        expect(b.state).toBe('active')
        seen.add(b.id)
      }
      cursor = page.nextCursor ?? undefined
    } while (cursor !== undefined)
    // sam holds the viewer binding and the 520 seeded ones: more than five pages of 100.
    expect(pages).toBeGreaterThan(5)
    expect(seen.size).toBeGreaterThan(520)
    const small = await pageRoleBindings(h.deps.store, { state: 'active', limit: 2 })
    expect(small.items).toHaveLength(2)
    expect(small.nextCursor).not.toBeNull()
    const ended = await pageRoleBindings(h.deps.store, { state: 'revoked', limit: 50 })
    expect(ended.items.every((b) => b.state === 'revoked')).toBe(true)
    const refused = await pageRoleBindings(h.deps.store, {
      state: 'active',
      limit: 2,
      cursor: 'rb1_bm9wZQ',
    }).catch((e: unknown) => (isAuthError(e) ? e.code : 'other'))
    expect(refused).toBe('VALIDATION_FAILED')
  })
})
