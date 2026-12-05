import { databaseBootstrapStatements } from '@exponetdb/postgres'
import { createDatabase, runAsSuperuser, serverFor } from '@exponetdb/testkit'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { type McpWorld, mcpWorld } from './support/mcp-int-world.ts'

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
async function productionTargetPlan(): Promise<{ id: string; planHash: string; class: string }> {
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
  const planned = await w.owner.browser.call('POST', '/api/v1/targets', {
    projectId,
    environmentId: w.ids.production,
    databaseId,
  })
  expect(planned.status, planned.text).toBe(201)
  expect(planned.body).toMatchObject({ approvals: { required: 1, given: 0 } })
  return planned.body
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
