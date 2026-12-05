import { planSetDigest } from '@exponetdb/auth'
import { databaseBootstrapStatements } from '@exponetdb/postgres'
import { createDatabase, runAsSuperuser, serverFor } from '@exponetdb/testkit'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { type McpWorld, mcpWorld } from './support/mcp-int-world.ts'
import type { Person } from './support/node-world.ts'

/**
 * The approval and confirmation UX of the 2026-12 maturation initiative
 * (workstream APR) over the real program and a real PostgreSQL 17 Control
 * Store and target server: every rule is enforced by the server, never by
 * the interface. D-7: apply and self-approve in one request.
 */
const pg17 = serverFor(17)
let w: McpWorld
let projectCounter = 0

beforeAll(async () => {
  w = await mcpWorld('exdb_it_http_approval_ux')
}, 300_000)

afterAll(async () => {
  await w?.stop()
})

type Audit = { action: string; refs: { operationId: string | null; planId: string | null } }

async function auditOf(action: string, planId: string): Promise<Audit[]> {
  const found = await w.owner.browser.call('GET', `/api/v1/audit-events?action=${action}&limit=500`)
  expect(found.status, found.text).toBe(200)
  return (found.body.items as Audit[]).filter((e) => e.refs.planId === planId)
}

/**
 * A plan of the owner that needs exactly one approval: registering a fresh
 * production target (rule `target.register-prod-approval`) in a new project.
 */
async function productionTargetPlan(
  as: Person = w.owner,
): Promise<{ id: string; planHash: string; class: string; projectId: string }> {
  projectCounter += 1
  const slug = `apr${projectCounter}`
  await w.planAndApply('/api/v1/projects', {
    product: w.ids.slug,
    slug,
    displayName: `Approval UX ${projectCounter}`,
  })
  const projects = await w.owner.browser.call('GET', `/api/v1/projects?product=${w.ids.slug}`)
  const projectId = projects.body.items.find((p: { slug: string }) => p.slug === slug).id
  const name = await createDatabase(pg17, `${w.ids.slug}_${slug}`)
  await runAsSuperuser(pg17, name, databaseBootstrapStatements(name))
  await w.planAndApply(`/api/v1/clusters/${w.ids.cluster}/databases`, { name })
  const dbs = await w.owner.browser.call('GET', `/api/v1/clusters/${w.ids.cluster}/databases`)
  const databaseId = dbs.body.items.find((d: { name: string }) => d.name === name).id
  const planned = await as.browser.call('POST', '/api/v1/targets', {
    projectId,
    environmentId: w.ids.production,
    databaseId,
  })
  expect(planned.status, planned.text).toBe(201)
  expect(planned.body).toMatchObject({ approvals: { required: 1, given: 0 } })
  return { ...planned.body, projectId }
}

/** A production target plan applied by its person: an operation awaiting one approval. */
async function awaiting(as: Person = w.owner) {
  const plan = await productionTargetPlan(as)
  await as.reauth()
  const applied = await as.browser.call('POST', `/api/v1/plans/${plan.id}/apply`, {})
  expect([applied.status, applied.body?.state], applied.text).toEqual([202, 'awaiting_approval'])
  return { ...plan, operationId: String(applied.body.id) }
}

async function impactOf(as: Person, operationIds: readonly string[]) {
  return as.browser.call('GET', `/api/v1/approvals/impact?operations=${operationIds.join(',')}`)
}

async function approvalsOfOperation(operationId: string): Promise<number> {
  const { rows } = await w.db.asSuperuser((c) =>
    c.query('SELECT count(*)::int AS n FROM approvals.plan_approvals WHERE operation_id = $1', [
      operationId,
    ]),
  )
  return Number(rows[0]?.n)
}

async function stateOf(operationId: string): Promise<string> {
  const op = await w.owner.browser.call('GET', `/api/v1/operations/${operationId}`)
  return String(op.body.state)
}

async function planState(planId: string): Promise<string> {
  const plan = await w.owner.browser.call('GET', `/api/v1/plans/${planId}`)
  expect(plan.status, plan.text).toBe(200)
  return String(plan.body.state)
}

describe('D-7: apply and self-approve in one step', () => {
  it('applies and records the self-approval in one request with one proof; both are audited', async () => {
    const plan = await productionTargetPlan()
    expect(plan.class).not.toBe('critical')
    await w.owner.reauth()
    const applied = await w.owner.browser.call('POST', `/api/v1/plans/${plan.id}/apply`, {
      selfApprove: { planHash: plan.planHash, acknowledgeSelfApproval: true },
    })
    expect([applied.status, applied.body?.code], applied.text).toEqual([202, undefined])
    // Queued at once: the one approval it needs is recorded, as a self-approval.
    expect(applied.body).toMatchObject({ state: 'queued' })
    const operationId = String(applied.body.id)
    for (const action of ['operation.accepted', 'approval.approve', 'approval.self_approval']) {
      const events = await auditOf(action, plan.id)
      expect(events.length, action).toBe(1)
      expect(events[0]?.refs.operationId).toBe(operationId)
    }
    await w.drive()
    const done = await w.owner.browser.call('GET', `/api/v1/operations/${operationId}`)
    expect(done.body).toMatchObject({ state: 'succeeded' })
  })

  it('refuses without a fresh proof and changes nothing: the plan stays active', async () => {
    const plan = await productionTargetPlan()
    await w.db.asSuperuser(async (c) => {
      // Test-only aging, as the auth suites do: the guards would refuse an edited time.
      await c.query('BEGIN')
      await c.query('SET LOCAL session_replication_role = replica')
      await c.query(
        `UPDATE auth.reauth_events SET occurred_at = occurred_at - interval '10 minutes'`,
      )
      await c.query(`UPDATE auth.web_sessions SET reauth_at = reauth_at - interval '10 minutes'
                      WHERE reauth_at IS NOT NULL`)
      await c.query('COMMIT')
    })
    const applied = await w.owner.browser.call('POST', `/api/v1/plans/${plan.id}/apply`, {
      selfApprove: { planHash: plan.planHash, acknowledgeSelfApproval: true },
    })
    expect([applied.status, applied.body?.code]).toEqual([401, 'REAUTH_REQUIRED'])
    expect(await planState(plan.id)).toBe('active')
    expect(await auditOf('approval.approve', plan.id)).toEqual([])
  })

  it('refuses another hash than the reviewed one before anything is applied', async () => {
    const plan = await productionTargetPlan()
    await w.owner.reauth()
    const applied = await w.owner.browser.call('POST', `/api/v1/plans/${plan.id}/apply`, {
      selfApprove: { planHash: `sha256:${'0'.repeat(64)}`, acknowledgeSelfApproval: true },
    })
    expect(applied.body?.code).toBe('PLAN_STALE')
    expect(await planState(plan.id)).toBe('active')
  })

  it('a plan that needs no approval, or a critical plan, keeps the ordinary path', async () => {
    // A staging plan needs no approval.
    const staging = await w.owner.browser.call('POST', '/api/v1/projects', {
      product: w.ids.slug,
      slug: 'apr-none',
      displayName: 'No approval',
    })
    expect(staging.status, staging.text).toBe(201)
    const none = await w.owner.browser.call('POST', `/api/v1/plans/${staging.body.id}/apply`, {
      selfApprove: { planHash: staging.body.planHash, acknowledgeSelfApproval: true },
    })
    expect([none.status, none.body?.code, none.body?.details]).toEqual([
      409,
      'SELF_APPROVAL_TWO_STEP',
      { reason: 'no_approval_required' },
    ])
    expect(await planState(staging.body.id)).toBe('active')
    // Decommissioning a target is critical: never in one step, whatever it requires.
    await w.owner.reauth()
    const critical = await w.owner.browser.call(
      'POST',
      `/api/v1/targets/${w.ids.stagingTarget}/decommission`,
      { reason: 'maintenance' },
    )
    expect(critical.status, critical.text).toBe(201)
    expect(critical.body.class).toBe('critical')
    await w.owner.reauth()
    const refused = await w.owner.browser.call('POST', `/api/v1/plans/${critical.body.id}/apply`, {
      selfApprove: { planHash: critical.body.planHash, acknowledgeSelfApproval: true },
    })
    expect([refused.status, refused.body?.code, refused.body?.details]).toEqual([
      409,
      'SELF_APPROVAL_TWO_STEP',
      { reason: 'critical_plan' },
    ])
    expect(await planState(critical.body.id)).toBe('active')
    await w.owner.browser.call('POST', `/api/v1/plans/${critical.body.id}/withdraw`, {})
  })

  it('a bearer client (the CLI) cannot self-approve: approvals need a Web App session', async () => {
    const plan = await productionTargetPlan()
    const token = await w.apiToken(['targets.read', 'registry.manage'], ['nonprod', 'prod'])
    const applied = await w.rest(token, 'POST', `/api/v1/plans/${plan.id}/apply`, {
      selfApprove: { planHash: plan.planHash, acknowledgeSelfApproval: true },
    })
    expect([applied.status, applied.body?.code, applied.body?.details]).toEqual([
      409,
      'SELF_APPROVAL_TWO_STEP',
      { reason: 'web_session_required' },
    ])
    expect(await planState(plan.id)).toBe('active')
  })
})

describe('D-9: batch approval with the combined impact', () => {
  it('shows the combined impact and approves an alike set in one decision; every approval is audited', async () => {
    const ops = [await awaiting(), await awaiting(), await awaiting()]
    const impact = await impactOf(
      w.owner,
      ops.map((o) => o.operationId),
    )
    expect(impact.status, impact.text).toBe(200)
    expect(impact.body).toMatchObject({
      count: 3,
      tiers: { prod: 3, nonprod: 0, unknown: 0 },
      kinds: [{ kind: 'target.register', count: 3 }],
      alike: { ok: true, reasons: [] },
      destructive: { yes: 0, no: 0, unknown: 3 },
    })
    expect(impact.body.actors).toEqual([
      expect.objectContaining({ actor: expect.objectContaining({ kind: 'human' }), count: 3 }),
    ])
    expect(impact.body.items.map((i: { planHash: string }) => i.planHash).sort()).toEqual(
      ops.map((o) => o.planHash).sort(),
    )
    const items = ops.map((o) => ({ operationId: o.operationId, planHash: o.planHash }))
    // Own plans: the self-approval is acknowledged once for the set.
    await w.owner.reauth()
    const unacknowledged = await w.owner.browser.call('POST', '/api/v1/approvals/batch-approve', {
      items,
      digest: impact.body.digest,
    })
    expect([unacknowledged.status, unacknowledged.body?.code]).toEqual([
      409,
      'APPROVAL_BATCH_REFUSED',
    ])
    expect(unacknowledged.body.details.reason).toBe('self_approval_unacknowledged')
    const approved = await w.owner.browser.call('POST', '/api/v1/approvals/batch-approve', {
      items,
      digest: impact.body.digest,
      acknowledgeSelfApproval: true,
    })
    expect(approved.status, approved.text).toBe(200)
    expect(approved.body.items).toHaveLength(3)
    for (const item of approved.body.items) {
      expect(item).toMatchObject({ state: 'queued', approval: { selfApproval: true } })
    }
    for (const o of ops) {
      expect(await approvalsOfOperation(o.operationId)).toBe(1)
      expect((await auditOf('approval.approve', o.id)).length).toBe(1)
    }
    const batch = await w.owner.browser.call(
      'GET',
      '/api/v1/audit-events?action=approval.approve_batch&limit=50',
    )
    expect(batch.status, batch.text).toBe(200)
    expect(batch.body.items.length, JSON.stringify(batch.body.items[0])).toBe(1)
    await w.drive()
  })

  it('refuses all when one hash changed, or the digest is not the one shown', async () => {
    const ops = [await awaiting(), await awaiting()]
    const impact = await impactOf(
      w.owner,
      ops.map((o) => o.operationId),
    )
    const [a, b] = ops
    if (a === undefined || b === undefined) throw new Error('two operations')
    const wrong = `sha256:${'1'.repeat(64)}`
    const items = [
      { operationId: a.operationId, planHash: a.planHash },
      { operationId: b.operationId, planHash: wrong },
    ]
    await w.owner.reauth()
    const shown = await w.owner.browser.call('POST', '/api/v1/approvals/batch-approve', {
      items,
      digest: impact.body.digest,
      acknowledgeSelfApproval: true,
    })
    expect([shown.body?.code, shown.body?.details]).toEqual([
      'APPROVAL_BATCH_REFUSED',
      { operationId: null, reason: 'digest_mismatch' },
    ])
    // A digest over the changed hash: the stale item refuses the whole batch.
    const stale = await w.owner.browser.call('POST', '/api/v1/approvals/batch-approve', {
      items,
      digest: planSetDigest('exponetdb/approval-batch/v1', [
        { planId: a.id, planHash: a.planHash },
        { planId: b.id, planHash: wrong },
      ]),
      acknowledgeSelfApproval: true,
    })
    expect([stale.body?.code, stale.body?.details]).toEqual([
      'APPROVAL_BATCH_REFUSED',
      { operationId: b.operationId, reason: 'plan_stale' },
    ])
    for (const o of ops) {
      expect(await approvalsOfOperation(o.operationId)).toBe(0)
      expect(await stateOf(o.operationId)).toBe('awaiting_approval')
    }
  })

  it('refuses all when the approver may not approve one of them; plans of two people need an acknowledgement', async () => {
    const own = await awaiting()
    const other = await awaiting()
    // An operator of the first plan's project only.
    const operator = await w.invitePerson(`op-${Date.now()}@example.test`, 'operator', {
      kind: 'project',
      projectId: own.projectId,
    })
    const ids = [own.operationId, other.operationId]
    // The impact of an operation the person may not decide answers like an unknown one.
    expect((await impactOf(operator, ids)).status).toBe(404)
    const shown = await impactOf(w.owner, ids)
    await operator.reauth()
    const refused = await operator.browser.call('POST', '/api/v1/approvals/batch-approve', {
      items: [
        { operationId: own.operationId, planHash: own.planHash },
        { operationId: other.operationId, planHash: other.planHash },
      ],
      digest: shown.body.digest,
    })
    expect([refused.status, refused.body?.code, refused.body?.details?.reason]).toEqual([
      409,
      'APPROVAL_BATCH_REFUSED',
      'permission_denied',
    ])
    expect(await approvalsOfOperation(own.operationId)).toBe(0)
    expect(await approvalsOfOperation(other.operationId)).toBe(0)
    // Another person's plan and the owner's own in one set: acknowledged actors, then approved.
    const admin = await w.invitePerson(`adm-${Date.now()}@example.test`, 'admin', {
      kind: 'global',
    })
    const mine = await awaiting()
    const theirs = await awaiting(admin)
    const mixed = await impactOf(w.owner, [mine.operationId, theirs.operationId])
    expect(mixed.body.actors).toHaveLength(2)
    await w.owner.reauth()
    const body = {
      items: [
        { operationId: mine.operationId, planHash: mine.planHash },
        { operationId: theirs.operationId, planHash: theirs.planHash },
      ],
      digest: mixed.body.digest,
      acknowledgeSelfApproval: true,
    }
    const unacknowledged = await w.owner.browser.call(
      'POST',
      '/api/v1/approvals/batch-approve',
      body,
    )
    expect(unacknowledged.body?.details?.reason).toBe('actors_unacknowledged')
    const approved = await w.owner.browser.call('POST', '/api/v1/approvals/batch-approve', {
      ...body,
      acknowledgeActors: true,
    })
    expect(approved.status, approved.text).toBe(200)
    expect(
      approved.body.items.map(
        (i: { approval: { selfApproval: boolean } }) => i.approval.selfApproval,
      ),
    ).toEqual(
      [mine, theirs]
        .sort((x, y) => (x.operationId < y.operationId ? -1 : 1))
        .map((x) => x === mine),
    )
    await w.drive()
  })

  it('two approvers deciding overlapping sets at once: one wins, the other is refused as a whole', async () => {
    const approver = await w.invitePerson(`apr-${Date.now()}@example.test`, 'operator', {
      kind: 'global',
    })
    const ops = [await awaiting(), await awaiting(), await awaiting()]
    const [a, b, c] = ops
    if (a === undefined || b === undefined || c === undefined) throw new Error('three operations')
    const first = await impactOf(w.owner, [a.operationId, b.operationId])
    const second = await impactOf(approver, [b.operationId, c.operationId])
    await w.owner.reauth()
    await approver.reauth()
    const [one, two] = await Promise.all([
      w.owner.browser.call('POST', '/api/v1/approvals/batch-approve', {
        items: [a, b].map((o) => ({ operationId: o.operationId, planHash: o.planHash })),
        digest: first.body.digest,
        acknowledgeSelfApproval: true,
      }),
      approver.browser.call('POST', '/api/v1/approvals/batch-approve', {
        items: [b, c].map((o) => ({ operationId: o.operationId, planHash: o.planHash })),
        digest: second.body.digest,
      }),
    ])
    const statuses = [one.status, two.status].sort()
    expect(statuses, `${one.text} ${two.text}`).toEqual([200, 409])
    const loser = one.status === 409 ? one : two
    expect(loser.body.code).toBe('APPROVAL_BATCH_REFUSED')
    expect(['not_awaiting_approval', 'duplicate']).toContain(loser.body.details.reason)
    // Every operation has at most one approval; the loser's other operation has none.
    expect(await approvalsOfOperation(b.operationId)).toBe(1)
    const loserOnly = one.status === 409 ? a : c
    expect(await approvalsOfOperation(loserOnly.operationId)).toBe(0)
    expect(await stateOf(loserOnly.operationId)).toBe('awaiting_approval')
  })

  it('never batches through a bearer client', async () => {
    const own = await awaiting()
    const token = await w.apiToken(['targets.read', 'registry.manage'], ['nonprod', 'prod'])
    const viaCli = await w.rest(token, 'POST', '/api/v1/approvals/batch-approve', {
      items: [{ operationId: own.operationId, planHash: own.planHash }],
      digest: `sha256:${'2'.repeat(64)}`,
    })
    expect(viaCli.status).toBe(403)
    expect(await approvalsOfOperation(own.operationId)).toBe(0)
  })
})

describe('P4: what applying will require, computed by the server', () => {
  it('states proof, approvals, one-step self-approval and the typed text from the stored decision', async () => {
    const prod = await productionTargetPlan()
    const read = await w.owner.browser.call('GET', `/api/v1/plans/${prod.id}`)
    expect(read.status, read.text).toBe(200)
    expect(read.body.confirmation).toMatchObject({
      proof: { required: true },
      approvals: 1,
      coolingSeconds: null,
      selfApproveInOneStep: true,
      why: expect.arrayContaining(['policy_requires_approval']),
      ruleIds: expect.arrayContaining(['target.register-prod-approval']),
    })
    const plain = await w.owner.browser.call('POST', '/api/v1/projects', {
      product: w.ids.slug,
      slug: 'apr-p4',
      displayName: 'Requirements',
    })
    const plainRead = await w.owner.browser.call('GET', `/api/v1/plans/${plain.body.id}`)
    expect(plainRead.body.confirmation).toMatchObject({
      approvals: 0,
      selfApproveInOneStep: false,
      typed: 'none',
    })
    await w.owner.reauth()
    const critical = await w.owner.browser.call(
      'POST',
      `/api/v1/targets/${w.ids.stagingTarget}/decommission`,
      { reason: 'maintenance' },
    )
    const criticalRead = await w.owner.browser.call('GET', `/api/v1/plans/${critical.body.id}`)
    expect(criticalRead.body.confirmation).toMatchObject({
      proof: { required: true, sources: expect.arrayContaining(['action']) },
      humanOnly: true,
      typed: 'path_and_effect',
      selfApproveInOneStep: false,
    })
    await w.owner.browser.call('POST', `/api/v1/plans/${critical.body.id}/withdraw`, {})
    await w.owner.browser.call('POST', `/api/v1/plans/${plain.body.id}/withdraw`, {})
  })
})
