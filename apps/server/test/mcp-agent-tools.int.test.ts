import type { Scope } from '@exponetdb/contracts'
import { newUlid } from '@exponetdb/kernel'
import { runAsSuperuser, serverFor } from '@exponetdb/testkit'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { bundle, DEFAULTS, McpCaller, type McpWorld, mcpWorld } from './support/mcp-int-world.ts'

/**
 * The tools of the maturation initiative (AGT) over the real program:
 * whoami, plan_explain, bundle_ingest and bundles_list, findings_list,
 * drift_checks_list and migration_resume_plan. Each calls the use case of
 * its REST route; none plans, applies or approves anything by itself.
 * Real PostgreSQL 17.
 */
const READ: Scope[] = ['targets.read', 'schema.read', 'diagnostics.read', 'migrations.read']

let w: McpWorld
let clientId: string
/** Nonprod only. */
let agent: McpCaller
/** Both tiers. */
let prodAgent: McpCaller

function columnBundle(id: string, column: string) {
  return bundle({
    id,
    name: `add-${column.replaceAll('_', '-')}`,
    up: `ALTER TABLE public.accounts ADD COLUMN ${column} text;\n`,
    verify: `-- check: ${column} exists\nSELECT count(*) = 1 AS ok FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'accounts' AND column_name = '${column}';\n`,
  })
}

/** The problem body of a refused tool call (the JSON line of its text). */
function refusalBody(result: { content: { text?: string }[] }): Record<string, unknown> {
  const line = (result.content[0]?.text ?? '').split('\n').find((l) => l.startsWith('{'))
  return JSON.parse(line ?? '{}') as Record<string, unknown>
}

beforeAll(async () => {
  w = await mcpWorld('exdb_it_mcp_agent_tools')
  clientId = await w.mcpClient('Orientation Agent')
  agent = new McpCaller(
    w.app,
    (
      await w.mcpToken(
        clientId,
        [...READ, 'migrations.plan', 'migrations.apply:nonprod'],
        ['nonprod'],
      )
    ).access_token,
  )
  prodAgent = new McpCaller(
    w.app,
    (
      await w.mcpToken(
        clientId,
        [...READ, 'migrations.plan', 'migrations.apply:nonprod', 'migrations.apply:prod'],
        ['nonprod', 'prod'],
      )
    ).access_token,
  )
}, 300_000)

afterAll(async () => {
  await w?.stop()
})

describe('agent orientation tools', () => {
  it('whoami names the grant: scopes, tiers, client, no secret', async () => {
    const me = await agent.call('whoami', {})
    expect(me.isError, me.content[0]?.text.slice(0, 300)).toBeUndefined()
    expect(me.structuredContent).toMatchObject({
      identity: { kind: 'human', identityId: expect.stringMatching(/^idn_/) },
      client: { kind: 'mcp', clientId: expect.stringMatching(/^cli_/) },
      credential: { type: 'access_token', grantId: expect.stringMatching(/^grt_/) },
      resource: 'mcp',
      restrictions: { tiers: ['nonprod'], targets: { kind: 'all' } },
      awaitingApproval: 0,
    })
    expect(me.structuredContent?.['scopes']).toEqual(
      [...READ, 'migrations.plan', 'migrations.apply:nonprod'].sort(),
    )
    // No token, no secret.
    expect(JSON.stringify(me.structuredContent)).not.toContain(agent.token)
    expect(JSON.stringify(me.structuredContent)).not.toMatch(/secret|password/i)
  })

  it('ingests bundles, lists them, and plans them by migrationIds', async () => {
    const project = `${w.ids.slug}/platform`
    const id = newUlid(Date.now())
    const ingested = await prodAgent.call('bundle_ingest', {
      project,
      bundles: [columnBundle(id, 'ingested_col')],
      defaults: DEFAULTS,
    })
    expect(ingested.isError, ingested.content[0]?.text.slice(0, 400)).toBeUndefined()
    expect(ingested.structuredContent?.['items']).toEqual([
      expect.objectContaining({ migrationId: id, status: 'stored', revision: 1 }),
    ])
    // The same bytes again: unchanged, nothing new stored.
    const again = await prodAgent.call('bundle_ingest', {
      project,
      bundles: [columnBundle(id, 'ingested_col')],
      defaults: DEFAULTS,
    })
    expect(again.structuredContent?.['items']).toEqual([
      expect.objectContaining({ migrationId: id, status: 'unchanged' }),
    ])
    const listed = await prodAgent.call('bundles_list', { project })
    expect(listed.isError, listed.content[0]?.text.slice(0, 300)).toBeUndefined()
    const items = (listed.structuredContent?.['items'] ?? []) as { migrationId: string }[]
    expect(items.map((i) => i.migrationId)).toContain(id)
    // An unknown project answers like a hidden one.
    const unknown = await prodAgent.call('bundles_list', { project: `${w.ids.slug}/nowhere` })
    expect(unknown.content[0]?.text).toMatch(/^Refused: NOT_FOUND\./)

    const planned = await prodAgent.call('migration_plan', {
      target: w.ids.stagingTarget,
      migrationIds: [id],
      defaults: DEFAULTS,
    })
    expect(planned.isError, planned.content[0]?.text.slice(0, 400)).toBeUndefined()
    expect(planned.structuredContent?.['decision']).toBe('allow')
    const applied = await prodAgent.call('plan_apply', {
      planId: planned.structuredContent?.['id'],
    })
    await w.drive()
    const done = await prodAgent.call('operation_get', {
      operationId: applied.structuredContent?.['id'],
    })
    expect(done.structuredContent).toMatchObject({
      state: 'succeeded',
      resolution: { kind: 'none' },
      verificationResults: {
        runs: [expect.objectContaining({ migrationId: id, status: 'passed', failures: [] })],
        truncated: false,
      },
    })
  })

  it('a nonprod-only grant is not offered the project tools; inline bundles stay its path', async () => {
    const listed = await agent.request('tools/list', {})
    const names = (listed.body.result.tools as { name: string }[]).map((t) => t.name)
    expect(names).toEqual(
      expect.arrayContaining(['whoami', 'plan_explain', 'findings_list', 'drift_checks_list']),
    )
    expect(names).not.toContain('bundle_ingest')
    expect(names).not.toContain('bundles_list')
  })

  it('plan_explain says why production needs a person, and why a plan without evidence is denied', async () => {
    const id = newUlid(Date.now())
    const staged = await agent.call('migration_plan', {
      target: w.ids.stagingTarget,
      bundles: [columnBundle(id, 'explained_col')],
      defaults: DEFAULTS,
      idempotencyKey: 'explain-staging',
    })
    await agent.call('plan_apply', { planId: staged.structuredContent?.['id'] })
    await w.drive()
    const prod = await prodAgent.call('migration_plan', {
      target: w.ids.productionTarget,
      migrationIds: [id],
      defaults: DEFAULTS,
    })
    const explained = await prodAgent.call('plan_explain', {
      planId: prod.structuredContent?.['id'],
    })
    expect(explained.isError, explained.content[0]?.text.slice(0, 400)).toBeUndefined()
    expect(explained.structuredContent).toMatchObject({
      decision: 'require',
      tier: 'prod',
      operationId: null,
      denials: [],
      requirements: [
        {
          kind: 'approval',
          satisfiedBy: 'person',
          imposedBy: expect.arrayContaining(['migration.agent-production']),
        },
      ],
      resolution: { kind: 'none', reason: expect.stringContaining('approval link') },
    })

    const unproven = newUlid(Date.now() + 1)
    const denied = await prodAgent.call('migration_plan', {
      target: w.ids.productionTarget,
      bundles: [columnBundle(unproven, 'unproven_col')],
      defaults: DEFAULTS,
    })
    expect(denied.content[0]?.text).toMatch(/^Refused: PLAN_DENIED\./)
    const why = await prodAgent.call('plan_explain', { planId: refusalBody(denied)['planId'] })
    expect(why.structuredContent).toMatchObject({
      decision: 'deny',
      resolution: { kind: 'fix_input' },
    })
    const rules = (why.structuredContent?.['denials'] ?? []) as { rule: string }[]
    expect(rules.map((r) => r.rule)).toContain('migration.staging-evidence')
    // A real production plan is not readable through a nonprod grant (REV-AGT P2-2): it answers
    // exactly like an unknown id, and its operation cannot be found by plan id either.
    const foreign = await agent.call('plan_explain', { planId: prod.structuredContent?.['id'] })
    const unknown = await agent.call('plan_explain', { planId: `pln_${newUlid(Date.now())}` })
    expect(foreign.content[0]?.text).toMatch(/^Refused: PLAN_NOT_FOUND\./)
    expect(unknown.content[0]?.text).toMatch(/^Refused: PLAN_NOT_FOUND\./)
    const byPlan = await agent.call('operation_list', { planId: prod.structuredContent?.['id'] })
    expect(byPlan.structuredContent?.['items']).toEqual([])
  })

  it('reads findings and the drift check history', async () => {
    const checked = await agent.call('drift_check', { target: w.ids.stagingTarget })
    expect(checked.isError, checked.content[0]?.text.slice(0, 300)).toBeUndefined()
    const history = await agent.call('drift_checks_list', { target: w.ids.stagingTarget })
    expect(history.isError, history.content[0]?.text.slice(0, 300)).toBeUndefined()
    expect(
      ((history.structuredContent?.['items'] ?? []) as { id: string }[]).map((i) => i.id),
    ).toContain(checked.structuredContent?.['id'])
    const findings = await agent.call('findings_list', {
      target: w.ids.stagingTarget,
      includeResolved: true,
    })
    expect(findings.isError, findings.content[0]?.text.slice(0, 300)).toBeUndefined()
    expect(Array.isArray(findings.structuredContent?.['items'])).toBe(true)
    // Production is outside the nonprod grant: it answers like an unknown target.
    const hidden = await agent.call('findings_list', { target: w.ids.productionTarget })
    expect(hidden.content[0]?.text).toMatch(/^Refused: TARGET_NOT_FOUND\./)
  })

  it('a resume plan for a migration that did not stop part-way is refused with a next step', async () => {
    const id = newUlid(Date.now())
    const refused = await agent.call('migration_resume_plan', {
      target: w.ids.stagingTarget,
      migrationId: id,
    })
    expect(refused.isError).toBe(true)
    const body = JSON.parse(
      (refused.content[0]?.text ?? '').split('\n').find((l) => l.startsWith('{')) ?? '{}',
    )
    // Nothing of this id stopped part-way on the target: nothing to continue (REV-AGT P2-2).
    expect(body).toMatchObject({ code: 'NOT_FOUND', resolution: { kind: 'fix_input' } })
    expect(body.remediation).toEqual(expect.any(String))
  })

  it('whoami counts the own operations waiting for a person', async () => {
    const before = (await prodAgent.call('whoami', {})).structuredContent?.['awaitingApproval']
    const id = newUlid(Date.now())
    const staged = await agent.call('migration_plan', {
      target: w.ids.stagingTarget,
      bundles: [columnBundle(id, 'waiting_col')],
      defaults: DEFAULTS,
    })
    const columns = { target: w.ids.stagingTarget, kinds: ['column'], limit: 1 }
    const cursor = (await agent.call('schema_search', columns)).structuredContent?.['nextCursor']
    expect(cursor).toEqual(expect.any(String))
    await agent.call('plan_apply', { planId: staged.structuredContent?.['id'] })
    await w.drive()
    // A page belongs to one state of the schema: the list starts again, it is not a drift.
    const later = await agent.call('schema_search', { ...columns, cursor })
    expect(later.content[0]?.text).toMatch(/^Refused: VALIDATION_FAILED/)
    expect(later.content[0]?.text).toContain('list again without cursor')
    const prod = await prodAgent.call('migration_plan', {
      target: w.ids.productionTarget,
      migrationIds: [id],
      defaults: DEFAULTS,
    })
    const waiting = await prodAgent.call('plan_apply', { planId: prod.structuredContent?.['id'] })
    expect(waiting.structuredContent?.['state']).toBe('awaiting_approval')
    // Nothing ran yet: the list names what it will run, so two waiting operations differ.
    const listed = await prodAgent.call('operation_list', {
      state: 'awaiting_approval',
      actor: 'self',
    })
    const items = (listed.structuredContent?.['items'] ?? []) as Record<string, unknown>[]
    expect(items.find((o) => o['id'] === waiting.structuredContent?.['id'])).toMatchObject({
      migrations: [{ migrationId: id, name: expect.any(String), applyOutcome: 'not_started' }],
    })
    const after = await prodAgent.call('whoami', {})
    expect(after.structuredContent?.['awaitingApproval']).toBe(Number(before) + 1)
    // The CLI's view of the same use case.
    const token = await w.apiToken(['targets.read'], ['nonprod'])
    const rest = await w.rest(token, 'GET', '/api/v1/me/credential')
    expect(rest.status, rest.text).toBe(200)
    expect(rest.body).toMatchObject({
      client: { kind: 'cli' },
      credential: { type: 'access_token' },
      resource: 'api',
      scopes: ['targets.read'],
    })
  })

  it('whoami works for a person bound at one project, over MCP and REST (REV-AGT P1-1)', async () => {
    const person = await w.invitePerson(`scoped-${Date.now()}@example.test`, 'developer', {
      kind: 'project',
      projectId: w.ids.project,
    })
    const token = (
      await w.mcpToken(clientId, ['targets.read', 'migrations.read'], ['nonprod'], { person })
    ).access_token
    const scoped = new McpCaller(w.app, token)
    const me = await scoped.call('whoami', {})
    expect(me.isError, me.content[0]?.text.slice(0, 300)).toBeUndefined()
    expect(me.structuredContent).toMatchObject({
      client: { kind: 'mcp' },
      scopes: ['migrations.read', 'targets.read'],
    })
    const cli = await w.apiToken(['targets.read'], ['nonprod'], person)
    const rest = await w.rest(cli, 'GET', '/api/v1/me/credential')
    expect(rest.status, rest.text).toBe(200)
  })

  it('validates bundles for a target a nonprod grant covers: aliases and every lint finding (UXT-5 F1)', async () => {
    const bare = await agent.call('migration_validate', { target: w.ids.stagingTarget })
    expect(bare.isError, bare.content[0]?.text.slice(0, 300)).toBeUndefined()
    expect(bare.structuredContent).toMatchObject({ lint: null })
    expect(bare.structuredContent?.['executionRoleAliases']).toContain(DEFAULTS.role)
    const linted = await agent.call('migration_validate', {
      target: w.ids.stagingTarget,
      bundles: [columnBundle(newUlid(Date.now()), 'validated_col')],
      defaults: DEFAULTS,
    })
    expect(linted.isError, linted.content[0]?.text.slice(0, 300)).toBeUndefined()
    const lint = linted.structuredContent?.['lint'] as { bundles: unknown[] } | null
    expect(lint?.bundles).toHaveLength(1)
    // Production is outside this grant: answered like an unknown target.
    const hidden = await agent.call('migration_validate', { target: w.ids.productionTarget })
    expect(hidden.content[0]?.text).toMatch(/^Refused: TARGET_NOT_FOUND\./)
  })

  it('operations name their client and filter by it; pending ids say whether they are planned (UXT-5 F7, F9)', async () => {
    const me = (await agent.call('whoami', {})).structuredContent ?? {}
    const myClient = (me['client'] as { clientId: string }).clientId
    const id = newUlid(Date.now())
    const planned = await agent.call('migration_plan', {
      target: w.ids.stagingTarget,
      bundles: [columnBundle(id, 'client_col')],
      defaults: DEFAULTS,
    })
    const status = await agent.call('migration_status', { target: w.ids.stagingTarget })
    const pending = (status.structuredContent?.['pending'] ?? []) as {
      migrationId: string
      planned: boolean
    }[]
    expect(pending.find((p) => p.migrationId === id)?.planned).toBe(true)
    expect(pending.every((p) => typeof p.planned === 'boolean')).toBe(true)
    const applied = await agent.call('plan_apply', { planId: planned.structuredContent?.['id'] })
    expect(applied.structuredContent?.['clientId']).toBe(myClient)
    await w.drive()
    const mine = await agent.call('operation_list', { client: myClient })
    const ids = (mine.structuredContent?.['items'] ?? []) as { id: string; clientId: string }[]
    expect(ids.map((o) => o.id)).toContain(applied.structuredContent?.['id'])
    expect(ids.every((o) => o.clientId === myClient)).toBe(true)
    const other = await agent.call('operation_list', { client: `cli_${newUlid(Date.now())}` })
    expect(other.structuredContent?.['items']).toEqual([])
  })

  it('plan_explain names self-approval, the apply deadline and the approval window (UXT-5 F10)', async () => {
    const id = newUlid(Date.now())
    const staged = await agent.call('migration_plan', {
      target: w.ids.stagingTarget,
      bundles: [columnBundle(id, 'deadline_col')],
      defaults: DEFAULTS,
    })
    await agent.call('plan_apply', { planId: staged.structuredContent?.['id'] })
    await w.drive()
    const prod = await prodAgent.call('migration_plan', {
      target: w.ids.productionTarget,
      migrationIds: [id],
      defaults: DEFAULTS,
    })
    const explained = await prodAgent.call('plan_explain', {
      planId: prod.structuredContent?.['id'],
    })
    expect(explained.structuredContent?.['requirements']).toEqual([
      expect.objectContaining({
        kind: 'approval',
        selfApproval: true,
        applyBefore: prod.structuredContent?.['expiresAt'],
        approvalWindowSeconds: 14_400,
      }),
    ])
  })

  it('plan_explain and the approval read the same setting: never that of the target', async () => {
    const set = (kind: string, id: string, revision: number, allowed: boolean, cooling = 600) =>
      w.db.asSuperuser((c) =>
        c.query(
          `INSERT INTO policy.rule_settings (scope_kind, scope_id, rule_id, revision, params, created_by)
           VALUES ($1, $2, 'approval.self-approval', $3, 
             jsonb_build_object('allowed', $4::boolean, 'criticalCoolingSeconds', $5::int), 'test')`,
          [kind, id, revision, allowed, cooling],
        ),
      )
    /**
     * What the explanation says, and whether the person's own approval is then taken: for a plan
     * the agent made for them, and for one they made themselves.
     */
    const both = async (column: string, by: 'agent' | 'person') => {
      const id = newUlid(Date.now())
      const staged = await agent.call('migration_plan', {
        target: w.ids.stagingTarget,
        bundles: [columnBundle(id, column)],
        defaults: DEFAULTS,
      })
      await agent.call('plan_apply', { planId: staged.structuredContent?.['id'] })
      await w.drive()
      const request = { migrationIds: [id], defaults: DEFAULTS }
      const target = w.ids.productionTarget
      const call = w.owner.browser
      const plan =
        by === 'agent'
          ? (await prodAgent.call('migration_plan', { target, ...request })).structuredContent
          : (await call.call('POST', `/api/v1/targets/${target}/migrations/plans`, request)).body
      const planId = String(plan?.['id'])
      const explained = await prodAgent.call('plan_explain', { planId })
      const requirements = explained.structuredContent?.['requirements'] as {
        kind: string
        selfApproval?: boolean
      }[]
      await w.owner.reauth()
      const applied =
        by === 'agent'
          ? (await prodAgent.call('plan_apply', { planId })).structuredContent
          : (await call.call('POST', `/api/v1/plans/${planId}/apply`, {})).body
      expect(applied?.['state']).toBe('awaiting_approval')
      const decided = await call.call('POST', `/api/v1/approvals/${applied?.['id']}/approve`, {
        planHash: plan?.['planHash'],
        acknowledgeSelfApproval: true,
      })
      if (decided.status === 200) await w.drive()
      else {
        expect(decided.body.code).toBe('POLICY_DENIED')
        await call.call('POST', `/api/v1/operations/${applied?.['id']}/cancel`, {})
      }
      return [requirements.find((r) => r.kind === 'approval')?.selfApproval, decided.status === 200]
    }
    // An old setting of the target, as one could be planned before: it forbids, the installation allows.
    await set('target', w.ids.productionTarget, 1, false)
    expect(await both('own_allowed', 'person')).toEqual([true, true])
    await set('target', w.ids.productionTarget, 2, true)
    await set('installation', 'installation', 1, false)
    expect(await both('own_refused', 'person')).toEqual([false, false])
    // What an agent made for a person is no self-approval: the person decides it.
    expect(await both('agent_made', 'agent')).toEqual([true, true])
    // A stored value the rule does not understand refuses every approval, and the explanation says so.
    await set('installation', 'installation', 2, true, 172_800)
    expect(await both('not_readable', 'agent')).toEqual([false, false])
    await set('installation', 'installation', 3, true)
  })
})

describe('UXT-5 round 2 (F13, F4, F8, F16, N5, N6, N9, N11)', () => {
  it('schema_diff takes a bare target string in both eras and names the accepted shapes otherwise (F13)', async () => {
    for (const era of ['modern', 'legacy'] as const) {
      const caller = new McpCaller(w.app, prodAgent.token, era)
      const bare = await caller.call('schema_diff', {
        left: w.ids.stagingTarget,
        right: `${w.ids.slug}/platform/production`,
      })
      expect(bare.isError, `${era}: ${bare.content[0]?.text.slice(0, 300)}`).toBeUndefined()
      const objects = await caller.call('schema_diff', {
        left: { target: w.ids.stagingTarget },
        right: { target: w.ids.productionTarget },
      })
      expect(objects.structuredContent).toEqual(bare.structuredContent)
      const wrong = await caller.call('schema_diff', { left: 7, right: { target: 'x' } })
      expect(wrong.content[0]?.text).toMatch(/^Refused: VALIDATION_FAILED\./)
      const body = refusalBody(wrong) as {
        details: { errors: { path: string; message: string }[] }
      }
      const left = body.details.errors.find((e) => e.path === '/left')
      expect(left?.message).toMatch(/tgt_ id or path .*\{"target": …\} or \{"fingerprint"/)
    }
  })

  it('tools/list annotates what each tool does in both eras: advisors_run records, plan_explain carries untrusted text (F14)', async () => {
    for (const era of ['modern', 'legacy'] as const) {
      const caller = new McpCaller(w.app, prodAgent.token, era)
      const listed = await caller.request('tools/list', {})
      const tools = listed.body.result.tools as {
        name: string
        annotations: Record<string, boolean>
      }[]
      const of = (name: string) => tools.find((t) => t.name === name)?.annotations
      expect(of('advisors_run'), era).toMatchObject({
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true,
      })
      expect(of('plan_explain'), era).toMatchObject({ readOnlyHint: true, openWorldHint: true })
      expect(of('schema_diff'), era).toMatchObject({ readOnlyHint: true })
    }
  })

  it('a hidden target names whoami in its remediation, the same text as an unknown one (F4)', async () => {
    const hidden = await agent.call('target_get', { target: w.ids.productionTarget })
    const unknown = await agent.call('target_get', { target: `${w.ids.slug}/platform/nowhere` })
    expect(refusalBody(hidden)['remediation']).toMatch(/whoami/)
    expect(refusalBody(hidden)['remediation']).toBe(refusalBody(unknown)['remediation'])
  })

  it('plans and operations say whether an agent acted (F8); lists name the migrations without their detail (F16)', async () => {
    const planned = await agent.call('migration_plan', {
      target: w.ids.stagingTarget,
      bundles: [columnBundle(newUlid(Date.now()), 'agent_flag_col')],
      defaults: DEFAULTS,
    })
    expect(planned.structuredContent?.['actor']).toMatchObject({
      kind: 'human',
      via: 'mcp',
      agent: true,
    })
    const applied = await agent.call('plan_apply', { planId: planned.structuredContent?.['id'] })
    await w.drive()
    const one = await agent.call('operation_get', {
      operationId: applied.structuredContent?.['id'],
    })
    expect(one.structuredContent?.['migrations']).toBeDefined()
    const plans = await agent.call('plan_list', { target: w.ids.stagingTarget, actor: 'self' })
    const listedPlan = (
      (plans.structuredContent?.['items'] ?? []) as { id: string; migrations?: unknown }[]
    ).find((p) => p.id === planned.structuredContent?.['id'])
    expect(listedPlan?.migrations).toEqual([
      { migrationId: expect.any(String), name: 'add-agent-flag-col' },
    ])
    const list = await agent.call('operation_list', { planId: planned.structuredContent?.['id'] })
    const [item] = (list.structuredContent?.['items'] ?? []) as Record<string, unknown>[]
    expect(item?.['id']).toBe(applied.structuredContent?.['id'])
    // What the operation changes is named in the list; gates and next steps stay on operation_get.
    expect(item?.['migrations']).toEqual([
      expect.objectContaining({ migrationId: expect.any(String), name: expect.any(String) }),
    ])
    expect(JSON.stringify(item?.['migrations'])).not.toMatch(/"(gate|nextSteps)"/)
    expect(item).not.toHaveProperty('verifications')
    expect(item?.['actor']).toMatchObject({ agent: true })
    // A person through the CLI is not an agent: the same use case over REST.
    const cli = await w.apiToken(
      ['targets.read', 'migrations.read', 'migrations.plan'],
      ['nonprod'],
    )
    const restPlan = await w.rest(
      cli,
      'POST',
      `/api/v1/targets/${w.ids.stagingTarget}/migrations/plans`,
      {
        bundles: [columnBundle(newUlid(Date.now() + 1), 'person_flag_col')],
        defaults: DEFAULTS,
      },
    )
    expect(restPlan.status, restPlan.text).toBe(201)
    expect(restPlan.body.actor).toMatchObject({ via: 'cli', agent: false })
  })

  it('cancel says what happened to a finished operation (N5) and a self-cancel is no rejection (N6)', async () => {
    const id = newUlid(Date.now())
    const staged = await agent.call('migration_plan', {
      target: w.ids.stagingTarget,
      bundles: [columnBundle(id, 'cancel_text_col')],
      defaults: DEFAULTS,
    })
    await agent.call('plan_apply', { planId: staged.structuredContent?.['id'] })
    await w.drive()
    const prod = await prodAgent.call('migration_plan', {
      target: w.ids.productionTarget,
      migrationIds: [id],
      defaults: DEFAULTS,
    })
    const waiting = await prodAgent.call('plan_apply', { planId: prod.structuredContent?.['id'] })
    const canceled = await prodAgent.call('operation_cancel', {
      operationId: waiting.structuredContent?.['id'],
    })
    expect(canceled.structuredContent).toMatchObject({
      state: 'canceled',
      failure: {
        code: 'OPERATION_CANCELLED',
        remediation: expect.stringMatching(/^Canceled by its requester/),
      },
    })
    expect(JSON.stringify(canceled.structuredContent?.['failure'])).not.toMatch(/reject/)
    const again = await prodAgent.call('operation_cancel', {
      operationId: waiting.structuredContent?.['id'],
    })
    expect(again.content[0]?.text).toMatch(
      /^Refused: OPERATION_NOT_CANCELABLE\. Next step: It was already canceled and never ran/,
    )
  })

  // REV-AGT R2 P2-1: the executor writes OPERATION_CANCELLED too when its worker loses the lease
  // while it runs. Such an operation is read as the executor leaves it (the state, the apply
  // outcome and the transition event with the code), never as its requester's cancel.
  it('an executor abort after a lost lease never reads as the requester cancel; a partial apply says resume', async () => {
    const cases = [
      {
        state: 'failed',
        apply: 'partially_applied',
        verification: 'not_applicable',
        text: /Part of the change was applied .*migration_resume_plan/,
      },
      {
        state: 'failed',
        apply: 'not_applied',
        verification: 'not_applicable',
        text: /Nothing was applied .*Plan again/,
      },
      {
        state: 'needs_attention',
        apply: 'unknown',
        verification: 'pending',
        text: /unknown\. Do not plan it again/,
      },
      {
        state: 'verification_failed',
        apply: 'applied',
        verification: 'error',
        text: /migration_verify/,
      },
    ] as const
    for (const [n, c] of cases.entries()) {
      const planned = await agent.call('migration_plan', {
        target: w.ids.stagingTarget,
        bundles: [columnBundle(newUlid(Date.now() + n), `lease_lost_${n}_col`)],
        defaults: DEFAULTS,
      })
      const applied = await agent.call('plan_apply', { planId: planned.structuredContent?.['id'] })
      const operationId = applied.structuredContent?.['id'] as string
      await w.drive()
      await w.db.asSuperuser(async (q) => {
        await q.query('BEGIN')
        await q.query('SET LOCAL session_replication_role = replica')
        await q.query(
          `UPDATE operations.operations SET state = $2, apply_outcome = $3, verification_outcome = $4
            WHERE operation_id = $1`,
          [operationId, c.state, c.apply, c.verification],
        )
        // As the executor's lost lease records it (executor.ts, the statement loop); even a
        // canceledBy naming the requester does not make it the requester's cancel.
        await q.query(
          `INSERT INTO operations.operation_events (operation_id, kind, from_state, to_state, detail)
           VALUES ($1, 'transition', 'running', $2, $3::jsonb)`,
          [
            operationId,
            c.state,
            JSON.stringify({ errorCode: 'OPERATION_CANCELLED', statementIndex: 1 }),
          ],
        )
        await q.query('COMMIT')
      })
      for (const era of ['modern', 'legacy'] as const) {
        const read = await new McpCaller(w.app, agent.token, era).call('operation_get', {
          operationId,
        })
        const failure = read.structuredContent?.['failure'] as { code: string; remediation: string }
        expect(failure.code, `${c.state}/${era}`).toBe('OPERATION_CANCELLED')
        expect(failure.remediation, `${c.state}/${era}`).toMatch(c.text)
        expect(failure.remediation, `${c.state}/${era}`).not.toMatch(/requester|nothing ran/)
      }
    }
  })

  it('plan_explain lists the blocking lint findings of a denied plan (N9)', async () => {
    const denied = await agent.call('migration_plan', {
      target: w.ids.stagingTarget,
      bundles: [columnBundle(newUlid(Date.now()), 'unknown_role_col')],
      defaults: { ...DEFAULTS, role: 'no_such_alias' },
    })
    expect(denied.content[0]?.text).toMatch(/^Refused: PLAN_DENIED\./)
    const why = await agent.call('plan_explain', { planId: refusalBody(denied)['planId'] })
    const findings = (why.structuredContent?.['findings'] ?? []) as {
      rule: string
      message: string
    }[]
    expect(findings.length).toBeGreaterThan(0)
    expect(findings.map((f) => f.rule)).toContain('execution_role')
  })

  it('a plan past its expiry reads expired, in plan_get and in the plan_list filter (N11)', async () => {
    const planned = await agent.call('migration_plan', {
      target: w.ids.stagingTarget,
      bundles: [columnBundle(newUlid(Date.now()), 'expired_plan_col')],
      defaults: DEFAULTS,
    })
    const planId = planned.structuredContent?.['id'] as string
    await w.db.asSuperuser(async (c) => {
      await c.query('BEGIN')
      await c.query('SET LOCAL session_replication_role = replica')
      await c.query(
        "UPDATE operations.plans SET created_at = created_at - interval '2 hours', expires_at = clock_timestamp() - interval '1 minute' WHERE plan_id = $1",
        [planId],
      )
      await c.query('COMMIT')
    })
    const read = await agent.call('plan_get', { planId })
    expect(read.structuredContent?.['state']).toBe('expired')
    expect(read.content[0]?.text).toMatch(/It is expired and can no longer be applied\./)
    const active = await agent.call('plan_list', { state: 'active', actor: 'self' })
    expect(
      ((active.structuredContent?.['items'] ?? []) as { id: string }[]).map((p) => p.id),
    ).not.toContain(planId)
    const expired = await agent.call('plan_list', { state: 'expired', actor: 'self' })
    expect(
      ((expired.structuredContent?.['items'] ?? []) as { id: string }[]).map((p) => p.id),
    ).toContain(planId)
  })
})

/** The way an agent finishes a concurrent index build that the rows did not allow. */
describe('a unique index on rows with duplicates', () => {
  it('names the failed statement, asks for the rows, then for the cleanup, and ends', async () => {
    const pg17 = serverFor(17)
    const onStaging = (sql: string) => runAsSuperuser(pg17, w.ids.stagingDatabase, [sql])
    await onStaging(
      "INSERT INTO public.accounts (id, note) VALUES (9001, 'twice'), (9002, 'twice')",
    )
    const id = newUlid(Date.now())
    const made = bundle({
      id,
      name: 'accounts-note-key',
      up: 'CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS accounts_note_key ON public.accounts (note);\n',
      verify:
        "-- check: the index is valid\nSELECT indisvalid AND indisready AS ok FROM pg_catalog.pg_index WHERE indexrelid = to_regclass('public.accounts_note_key');\n",
    })
    const yaml = made.files['migration.yaml']
      .replace('transactional: true', 'transactional: false')
      .replace(
        'declared: additive',
        'declared: potentially_breaking\n  notes: "A second account with the same note is refused from now on."',
      )
    const planned = await agent.call('migration_plan', {
      target: w.ids.stagingTarget,
      bundles: [{ ...made, files: { ...made.files, 'migration.yaml': yaml } }],
      defaults: DEFAULTS,
    })
    expect(planned.isError, planned.content[0]?.text.slice(0, 900)).toBeUndefined()
    const run = async (planId: unknown) => {
      const applied = await agent.call('plan_apply', { planId })
      expect(applied.isError, applied.content[0]?.text.slice(0, 600)).toBeUndefined()
      await w.drive()
      return agent.call('operation_get', { operationId: applied.structuredContent?.['id'] })
    }

    const stopped = await run(planned.structuredContent?.['id'])
    const text = stopped.content[0]?.text ?? ''
    expect(text).toContain(
      `Migration ${id}: MIGRATION_EXECUTION_FAILED at statement 1 (statementIndex 0), unique_violation.`,
    )
    expect(text).toMatch(/Next step: Rows share a value that must be unique/)
    expect(stopped.structuredContent).toMatchObject({
      applyOutcome: 'partially_applied',
      failure: {
        message: expect.stringMatching(
          /^Statement 1 .*failed.*unique_violation.*verify\.sql is not the cause/,
        ),
      },
      resolution: { kind: 'ask_human' },
    })

    const status = await agent.call('migration_status', { target: w.ids.stagingTarget })
    expect(status.content[0]?.text).toContain(
      `Migration ${id} started outside a transaction and is not finished`,
    )
    expect(status.content[0]?.text).toContain(
      `It ran last in operation ${String(stopped.structuredContent?.['id'])}.`,
    )
    const other = await agent.call('migration_plan', {
      target: w.ids.stagingTarget,
      bundles: [columnBundle(newUlid(Date.now() + 1), 'while_stopped_col')],
      defaults: DEFAULTS,
    })
    expect(other.content[0]?.text).toMatch(
      /^Refused: MIGRATION_INCOMPLETE\. Next step: .*migration_resume_plan/,
    )

    const resume = (cleanup?: boolean) =>
      agent.call('migration_resume_plan', {
        target: w.ids.stagingTarget,
        migrationId: id,
        ...(cleanup === undefined ? {} : { cleanup }),
      })
    const denied = await resume()
    expect(denied.content[0]?.text).toMatch(
      /^Refused: PLAN_DENIED\. Next step: Call migration_resume_plan again with cleanup: true/,
    )
    expect(refusalBody(denied)['resolution']).toMatchObject({ kind: 'replan' })
    const why = await agent.call('plan_explain', { planId: refusalBody(denied)['planId'] })
    expect(why.structuredContent).toMatchObject({
      findings: [{ rule: 'resume_cleanup_required', migrationId: id }],
      resolution: { kind: 'replan', reason: expect.stringContaining('cleanup: true') },
    })

    await onStaging('DELETE FROM public.accounts WHERE id = 9002')
    const cleaned = await resume(true)
    expect(cleaned.isError, cleaned.content[0]?.text.slice(0, 900)).toBeUndefined()
    expect(cleaned.content[0]?.text).toContain(
      `It finishes migration ${id} from statement 1 (statementIndex 0) of 1. First it drops the INVALID index`,
    )
    // While the resume waits for the worker, the status names it, and still what stopped before.
    const waiting = await agent.call('plan_apply', { planId: cleaned.structuredContent?.['id'] })
    const meanwhile = await agent.call('migration_status', { target: w.ids.stagingTarget })
    expect(meanwhile.content[0]?.text).toContain(
      `It ran last in operation ${String(stopped.structuredContent?.['id'])}. Operation ${String(waiting.structuredContent?.['id'])} for it is queued: read it`,
    )
    const done = await run(cleaned.structuredContent?.['id'])
    expect(done.structuredContent).toMatchObject({ state: 'succeeded' })
    expect(done.content[0]?.text.split('\n')[0]).not.toContain('Applied is not verified')
  })

  it('gives the migration up when the rows are right as they are', async () => {
    const onStaging = (sql: string) => runAsSuperuser(serverFor(17), w.ids.stagingDatabase, [sql])
    await onStaging(
      "INSERT INTO public.accounts (id, note) VALUES (9101, 'same-1'), (9102, 'same-2')",
    )
    const id = newUlid(Date.now())
    const made = bundle({
      id,
      name: 'accounts-note-unique',
      up: 'CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS accounts_note_unique ON public.accounts (left(note, 4));\n',
      verify:
        "-- check: the index is valid\nSELECT indisvalid AS ok FROM pg_catalog.pg_index WHERE indexrelid = to_regclass('public.accounts_note_unique');\n",
    })
    const yaml = made.files['migration.yaml']
      .replace('transactional: true', 'transactional: false')
      .replace(
        'declared: additive',
        'declared: potentially_breaking\n  notes: "A second account with the same note is refused from now on."',
      )
    const planned = await agent.call('migration_plan', {
      target: w.ids.stagingTarget,
      bundles: [{ ...made, files: { ...made.files, 'migration.yaml': yaml } }],
      defaults: DEFAULTS,
    })
    const run = async (planId: unknown) => {
      const applied = await agent.call('plan_apply', { planId })
      expect(applied.isError, applied.content[0]?.text.slice(0, 600)).toBeUndefined()
      const operationId = applied.structuredContent?.['id']
      // Which migration it is about is known before it starts.
      expect((await agent.call('operation_get', { operationId })).structuredContent).toMatchObject({
        migrations: [{ migrationId: id, applyOutcome: 'not_started' }],
      })
      await w.drive()
      return agent.call('operation_get', { operationId })
    }
    const stopped = await run(planned.structuredContent?.['id'])
    expect(stopped.structuredContent).toMatchObject({ applyOutcome: 'partially_applied' })

    const giveUp = (more: Record<string, unknown> = {}) =>
      agent.call('migration_resume_plan', {
        target: w.ids.stagingTarget,
        migrationId: id,
        giveUp: true,
        ...more,
      })
    expect((await giveUp({ cleanup: true })).content[0]?.text).toMatch(
      /^Refused: VALIDATION_FAILED/,
    )
    const kept = await giveUp({ cleanup: false })
    expect(kept.content[0]?.text).toContain('an INVALID index stays and is named in the plan')
    const plan = await giveUp()
    expect(plan.isError, plan.content[0]?.text.slice(0, 900)).toBeUndefined()
    expect(plan.structuredContent).toMatchObject({ kind: 'migration.give_up' })
    expect(plan.content[0]?.text).toContain(
      `It ends migration ${id} without completing it: it stays not applied, 0 finished statement(s) stay, the INVALID index it left is dropped.`,
    )
    const done = await run(plan.structuredContent?.['id'])
    expect(done.structuredContent).toMatchObject({
      state: 'succeeded',
      migrations: [{ migrationId: id, applyOutcome: 'not_applied' }],
      resolution: {
        kind: 'none',
        reason: expect.stringContaining('the INVALID index it left is dropped'),
      },
    })

    expect(done.content[0]?.text.split('\n')[1]).toMatch(
      /^The migration is given up .* not applied/,
    )
    // The target takes the next migration, and the one given up is only pending.
    const next = await agent.call('migration_plan', {
      target: w.ids.stagingTarget,
      bundles: [columnBundle(newUlid(Date.now() + 1), 'after_giving_up_col')],
      defaults: DEFAULTS,
    })
    expect(next.isError, next.content[0]?.text.slice(0, 900)).toBeUndefined()
    const status = await agent.call('migration_status', { target: w.ids.stagingTarget })
    expect(status.content[0]?.text).not.toContain('is not finished')
    const operationId = done.structuredContent?.['id']
    expect(status.structuredContent?.['pending']).toContainEqual(
      expect.objectContaining({
        migrationId: id,
        givenUp: { at: expect.any(String), operationId },
      }),
    )
    expect(status.content[0]?.text).toContain(`Given up after it stopped part-way: ${id} (`)
    // The same migration again, under its id; this time its index is left where it is.
    const replanned = await agent.call('migration_plan', {
      target: w.ids.stagingTarget,
      bundles: [{ ...made, files: { ...made.files, 'migration.yaml': yaml } }],
      defaults: DEFAULTS,
    })
    expect(replanned.isError, replanned.content[0]?.text.slice(0, 900)).toBeUndefined()
    const twice = await run(replanned.structuredContent?.['id'])
    expect(twice.structuredContent).toMatchObject({ applyOutcome: 'partially_applied' })
    const left = await run((await giveUp({ cleanup: false })).structuredContent?.['id'])
    expect(left.structuredContent).toMatchObject({
      state: 'succeeded',
      resolution: { kind: 'none', reason: expect.stringContaining('an INVALID index stays') },
    })
    await onStaging('DROP INDEX public.accounts_note_unique')
    await onStaging('DELETE FROM public.accounts WHERE id IN (9101, 9102)')
  })
})
