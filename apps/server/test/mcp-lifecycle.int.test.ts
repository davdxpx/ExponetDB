import type { Scope } from '@exponetdb/contracts'
import { newUlid, systemClock } from '@exponetdb/kernel'
import { expireAwaitingApprovals, WORKER_ACTOR } from '@exponetdb/operations'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { bundle, DEFAULTS, McpCaller, type McpWorld, mcpWorld } from './support/mcp-int-world.ts'

/**
 * The lifecycle an agent must be able to read without guessing (maturation
 * AGT): an approval rejected or expired cancels the operation and consumes
 * the plan, so the next step is a new plan; an operation queued behind one
 * that needs attention is blocked until a person acts; a plan without an
 * idempotency key is a new plan every call. Real PostgreSQL 17.
 */
const READ: Scope[] = ['targets.read', 'schema.read', 'diagnostics.read', 'migrations.read']

let w: McpWorld
let agent: McpCaller
let prodAgent: McpCaller

function columnBundle(id: string, column: string) {
  return bundle({
    id,
    name: `add-${column.replaceAll('_', '-')}`,
    up: `ALTER TABLE public.accounts ADD COLUMN ${column} text;\n`,
    verify: `-- check: ${column} exists\nSELECT count(*) = 1 AS ok FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'accounts' AND column_name = '${column}';\n`,
  })
}

beforeAll(async () => {
  w = await mcpWorld('exdb_it_mcp_lifecycle')
  const clientId = await w.mcpClient('Lifecycle Agent')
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

async function get(caller: McpCaller, operationId: unknown) {
  return (await caller.call('operation_get', { operationId })).structuredContent ?? {}
}

/** Applies a bundle on staging (the evidence), then plans and applies it on production: it waits. */
async function waitingOnProduction(column: string) {
  const id = newUlid(Date.now())
  const staged = await agent.call('migration_plan', {
    target: w.ids.stagingTarget,
    bundles: [columnBundle(id, column)],
    defaults: DEFAULTS,
  })
  const onStaging = await agent.call('plan_apply', { planId: staged.structuredContent?.['id'] })
  await w.drive()
  expect(await get(agent, onStaging.structuredContent?.['id'])).toMatchObject({
    state: 'succeeded',
    resolution: { kind: 'none' },
  })
  const planned = await prodAgent.call('migration_plan', {
    target: w.ids.productionTarget,
    migrationIds: [id],
    defaults: DEFAULTS,
  })
  const plan = planned.structuredContent ?? {}
  const applied = await prodAgent.call('plan_apply', { planId: plan['id'] })
  const operation = applied.structuredContent ?? {}
  expect(operation['state']).toBe('awaiting_approval')
  return { plan, operation }
}

describe('lifecycle signals for agents', () => {
  it('a pending approval says who acts and until when; a rejection says the plan is consumed: replan', async () => {
    const { plan, operation } = await waitingOnProduction('rejected_col')
    expect(operation).toMatchObject({
      approval: { required: 1, given: 0, outcome: 'pending', expiresAt: expect.any(String) },
      nextAction: 'approve',
      resolution: { kind: 'ask_human', pollAfterSeconds: expect.any(Number) },
    })
    // About four hours from now (the approval window).
    const ms = Date.parse(String((operation['approval'] as { expiresAt: string }).expiresAt))
    expect(ms - Date.now()).toBeGreaterThan(3.9 * 3600_000)
    expect(ms - Date.now()).toBeLessThan(4.1 * 3600_000)

    // The plan names its operation; the operation is found by its plan (a lost plan_apply answer).
    const read = await prodAgent.call('plan_get', { planId: plan['id'] })
    expect(read.structuredContent?.['operationId']).toBe(operation['id'])
    const listed = await prodAgent.call('operation_list', { planId: plan['id'] })
    const items = (listed.structuredContent?.['items'] ?? []) as { id: string }[]
    expect(items.map((o) => o.id)).toEqual([operation['id']])

    await w.owner.reauth()
    const rejected = await w.owner.browser.call(
      'POST',
      `/api/v1/approvals/${operation['id']}/reject`,
      { planHash: plan['planHash'] },
    )
    expect(rejected.status, rejected.text).toBe(200)
    const after = await get(prodAgent, operation['id'])
    expect(after).toMatchObject({
      state: 'canceled',
      applyOutcome: 'not_started',
      errorCode: 'OPERATION_CANCELLED',
      approval: { required: 1, given: 0, outcome: 'rejected', expiresAt: null },
      nextAction: 'replan',
      resolution: { kind: 'replan', reason: expect.stringMatching(/rejected.*consumed/) },
    })
    // The plan is consumed: applying it again returns the same canceled operation, never a new run.
    const again = await prodAgent.call('plan_apply', { planId: plan['id'] })
    expect(again.structuredContent?.['id']).toBe(operation['id'])
    expect(again.structuredContent?.['state']).toBe('canceled')
  })

  it('an expired approval says the plan is consumed: replan', async () => {
    const { operation } = await waitingOnProduction('expired_col')
    await w.db.asSuperuser(async (c) => {
      await c.query('BEGIN')
      await c.query('SET LOCAL session_replication_role = replica')
      await c.query(
        `UPDATE operations.operations SET created_at = clock_timestamp() - interval '4 hours 1 minute'
          WHERE operation_id = $1`,
        [operation['id']],
      )
      await c.query('COMMIT')
    })
    await w.db
      .store('exdb_worker')
      .transaction('test.approvals.expire', (tx) =>
        expireAwaitingApprovals(tx, WORKER_ACTOR, { clock: systemClock }),
      )
    expect(await get(prodAgent, operation['id'])).toMatchObject({
      state: 'canceled',
      errorCode: 'APPROVAL_EXPIRED',
      approval: { outcome: 'expired', expiresAt: null },
      nextAction: 'replan',
      resolution: { kind: 'replan', reason: expect.stringMatching(/approval window/) },
    })
  })

  it('a requester canceling its own waiting operation ends it: nothing to do', async () => {
    const { operation } = await waitingOnProduction('withdrawn_col')
    const canceled = await prodAgent.call('operation_cancel', { operationId: operation['id'] })
    expect(canceled.structuredContent).toMatchObject({
      state: 'canceled',
      approval: { outcome: 'withdrawn' },
      nextAction: 'none',
      resolution: { kind: 'none' },
      // It never ran: its migrations are named, and none of them waits for a verification.
      migrations: [{ applyOutcome: 'not_started', verificationOutcome: 'not_applicable' }],
    })
  })

  it('names the missing execution value and where it is set (round 2, UXT-1 N-05, UXT-4 F1)', async () => {
    // The walkthrough's request: execution.role in the manifest, no searchPath anywhere.
    const id = newUlid(Date.now())
    const withRole = columnBundle(id, 'no_path_col')
    withRole.files['migration.yaml'] = withRole.files['migration.yaml'].replace(
      '  transactional: true\n',
      '  transactional: true\n  role: owner\n',
    )
    const { searchPath: _path, role: _role, ...noPath } = DEFAULTS
    const refused = await agent.call('migration_plan', {
      target: w.ids.stagingTarget,
      bundles: [withRole],
      defaults: noPath,
    })
    const text = refused.content[0]?.text ?? ''
    expect(text).toMatch(/^Refused: MIGRATION_MANIFEST_INVALID\. Next step: Give a search path/)
    const body = JSON.parse(text.split('\n').find((l) => l.startsWith('{')) ?? '{}') as {
      details?: { errors?: { path: string; code: string; message: string }[] }
      remediation?: string
    }
    expect(body.details?.errors?.[0]).toMatchObject({
      path: '/execution/searchPath',
      code: 'unresolved_search_path',
      message: expect.stringContaining('defaults.searchPath'),
    })
    expect(body.remediation).toMatch(/defaults\.searchPath/)
    // Without a role either: the role is named first.
    const noRole = await agent.call('migration_plan', {
      target: w.ids.stagingTarget,
      bundles: [columnBundle(newUlid(Date.now() + 1), 'no_role_col')],
      defaults: noPath,
    })
    expect(noRole.content[0]?.text).toMatch(/"path":"\/execution\/role"/)
    expect(noRole.content[0]?.text).toMatch(/Next step: Name an execution role alias/)
  })

  it('a denied plan names its findings and does not bind the idempotency key (round 2, UXT-5 N7, N9, N1)', async () => {
    const id = newUlid(Date.now())
    const wrong = { ...DEFAULTS, role: 'app_migrator' }
    // N1: validation reports the alias the plan would be denied for, with the known aliases.
    const validated = await agent.call('migration_validate', {
      target: w.ids.stagingTarget,
      bundles: [columnBundle(id, 'keyed_col')],
      defaults: wrong,
    })
    expect(validated.isError, validated.content[0]?.text.slice(0, 300)).toBeUndefined()
    const aliases = validated.structuredContent?.['executionRoleAliases'] as string[]
    const lint = validated.structuredContent?.['lint'] as
      | { bundles: { findings: { rule: string }[] }[] }
      | undefined
    const found = (lint?.bundles[0]?.findings ?? []).find((f) => f.rule === 'execution_role')
    expect(found).toMatchObject({
      blocking: true,
      message: `Execution role alias app_migrator is not resolved on this target (unmapped_alias). Known aliases: ${aliases.join(', ')}.`,
    })

    const denied = await agent.call('migration_plan', {
      target: w.ids.stagingTarget,
      bundles: [columnBundle(id, 'keyed_col')],
      defaults: wrong,
      idempotencyKey: 'r2-keyed-1',
    })
    expect(denied.content[0]?.text).toMatch(/^Refused: PLAN_DENIED\./)
    const planId = (
      JSON.parse(
        (denied.content[0]?.text ?? '').split('\n').find((l) => l.startsWith('{')) ?? '{}',
      ) as { planId?: string }
    ).planId
    // N9: plan_explain names the finding, not only the rule.
    const why = await agent.call('plan_explain', { planId })
    const findings = why.structuredContent?.['findings'] as
      | { migrationId: string; rule: string; message: string }[]
      | undefined
    expect(findings).toEqual([
      expect.objectContaining({
        migrationId: id,
        rule: 'execution_role',
        message: expect.stringContaining('app_migrator'),
        file: 'migration.yaml',
        statementIndex: null,
      }),
    ])
    // N7: the corrected request may use the same key; then the key replays that plan.
    const corrected = {
      target: w.ids.stagingTarget,
      bundles: [columnBundle(id, 'keyed_col')],
      defaults: DEFAULTS,
      idempotencyKey: 'r2-keyed-1',
    }
    const fixed = await agent.call('migration_plan', corrected)
    expect(fixed.isError, fixed.content[0]?.text.slice(0, 300)).toBeUndefined()
    expect(fixed.structuredContent?.['decision']).toBe('allow')
    const replay = await agent.call('migration_plan', corrected)
    expect(replay.structuredContent?.['id']).toBe(fixed.structuredContent?.['id'])
    await agent.call('plan_withdraw', { planId: fixed.structuredContent?.['id'] })
  })

  it('a plan without an idempotency key is a new plan every call; with a key it is the first one', async () => {
    const id = newUlid(Date.now())
    const request = {
      target: w.ids.stagingTarget,
      bundles: [columnBundle(id, 'dup_col')],
      defaults: DEFAULTS,
    }
    const one = await agent.call('migration_plan', request)
    const two = await agent.call('migration_plan', request)
    expect(one.structuredContent?.['id']).not.toBe(two.structuredContent?.['id'])
    // Both are active and appliable: the duplicate-plan hazard the descriptions warn about.
    for (const p of [one, two]) {
      expect(p.structuredContent?.['decision']).toBe('allow')
      expect(p.structuredContent?.['operationId'] ?? null).toBeNull()
    }
    const keyed = { ...request, idempotencyKey: 'dup-col-1' }
    const first = await agent.call('migration_plan', keyed)
    const replay = await agent.call('migration_plan', keyed)
    expect(replay.structuredContent?.['id']).toBe(first.structuredContent?.['id'])
    for (const p of [one, two, first]) {
      await agent.call('plan_withdraw', { planId: p.structuredContent?.['id'] })
    }
  })

  it('an operation queued behind one that needs attention says it is blocked and who must act', async () => {
    // A finished staging operation, made to need attention as a verification that could not
    // run leaves it, still holding the target's schema domain.
    const firstId = newUlid(Date.now())
    const planned = await agent.call('migration_plan', {
      target: w.ids.stagingTarget,
      bundles: [columnBundle(firstId, 'stuck_col')],
      defaults: DEFAULTS,
    })
    const applied = await agent.call('plan_apply', { planId: planned.structuredContent?.['id'] })
    const stuck = String(applied.structuredContent?.['id'])
    await w.drive()
    await w.db.asSuperuser(async (c) => {
      await c.query('BEGIN')
      await c.query('SET LOCAL session_replication_role = replica')
      await c.query(
        `UPDATE operations.operations SET state = 'needs_attention', verification_outcome = 'error'
          WHERE operation_id = $1`,
        [stuck],
      )
      await c.query(
        'INSERT INTO operations.operation_locks (domain_key, operation_id) VALUES ($1, $2)',
        [`target:${w.ids.stagingTarget}:schema`, stuck],
      )
      await c.query('COMMIT')
    })
    expect(await get(agent, stuck)).toMatchObject({
      state: 'needs_attention',
      resolution: { kind: 'ask_human' },
    })

    const next = await agent.call('migration_plan', {
      target: w.ids.stagingTarget,
      bundles: [columnBundle(newUlid(Date.now() + 1), 'behind_col')],
      defaults: DEFAULTS,
    })
    expect(next.isError, next.content[0]?.text.slice(0, 300)).toBeUndefined()
    const queued = await agent.call('plan_apply', { planId: next.structuredContent?.['id'] })
    await w.drive()
    const behind = await get(agent, queued.structuredContent?.['id'])
    expect(behind).toMatchObject({
      state: 'queued',
      waitingFor: { operationId: stuck },
      blockedBy: { operationId: stuck, state: 'needs_attention', actor: 'person' },
      nextAction: 'wait',
      resolution: {
        kind: 'ask_human',
        reason: expect.stringContaining(stuck),
      },
    })
    // With an unknown outcome a worker looks again by itself, so the agent waits.
    const change = (statement: string) =>
      w.db.asSuperuser(async (c) => {
        await c.query('BEGIN')
        await c.query('SET LOCAL session_replication_role = replica')
        expect((await c.query(statement, [stuck])).rowCount).toBe(1)
        await c.query('COMMIT')
      })
    await change(
      `UPDATE operations.operations SET apply_outcome = 'unknown' WHERE operation_id = $1`,
    )
    expect(await get(agent, queued.structuredContent?.['id'])).toMatchObject({
      blockedBy: { operationId: stuck, state: 'needs_attention', actor: 'operator' },
      resolution: { kind: 'wait', pollAfterSeconds: 60 },
    })
    // A migration that stopped half-way stays unknown until a person resumes it.
    await change(
      `UPDATE migrations.operation_migrations
          SET apply_outcome = 'unknown', error_code = 'MIGRATION_INCOMPLETE' WHERE operation_id = $1`,
    )
    expect(await get(agent, queued.structuredContent?.['id'])).toMatchObject({
      blockedBy: { operationId: stuck, state: 'needs_attention', actor: 'person' },
      resolution: { kind: 'ask_human' },
    })
    expect((await get(agent, stuck))?.['resolution']).toMatchObject({
      reason: expect.stringContaining('only a person can decide'),
    })
    // The agent may withdraw its place: it never ran.
    const canceled = await agent.call('operation_cancel', {
      operationId: queued.structuredContent?.['id'],
    })
    expect(canceled.structuredContent?.['state']).toBe('canceled')
    // Leave the target as found: the stuck operation back to its real outcome, its domain free.
    await w.db.asSuperuser(async (c) => {
      await c.query('BEGIN')
      await c.query('SET LOCAL session_replication_role = replica')
      await c.query('DELETE FROM operations.operation_locks WHERE operation_id = $1', [stuck])
      await c.query(
        `UPDATE operations.operations
            SET state = 'succeeded', apply_outcome = 'applied', verification_outcome = 'passed'
          WHERE operation_id = $1`,
        [stuck],
      )
      await c.query(
        `UPDATE migrations.operation_migrations SET apply_outcome = 'applied', error_code = NULL
          WHERE operation_id = $1`,
        [stuck],
      )
      await c.query('COMMIT')
    })
  })

  it('a plan that went stale in the queue says what changed (UXT-5 F5)', async () => {
    const first = await agent.call('migration_plan', {
      target: w.ids.stagingTarget,
      bundles: [columnBundle(newUlid(Date.now()), 'race_a')],
      defaults: DEFAULTS,
    })
    const second = await agent.call('migration_plan', {
      target: w.ids.stagingTarget,
      bundles: [columnBundle(newUlid(Date.now() + 1), 'race_b')],
      defaults: DEFAULTS,
    })
    // Both accepted against the same ledger; the second goes stale when the first ran.
    const a = await agent.call('plan_apply', { planId: first.structuredContent?.['id'] })
    const b = await agent.call('plan_apply', { planId: second.structuredContent?.['id'] })
    await w.drive()
    expect(await get(agent, a.structuredContent?.['id'])).toMatchObject({ state: 'succeeded' })
    const stale = await get(agent, b.structuredContent?.['id'])
    expect(stale).toMatchObject({
      state: 'failed',
      errorCode: 'PLAN_STALE',
      failure: {
        code: 'PLAN_STALE',
        message: expect.stringContaining('no longer matches'),
        remediation: expect.any(String),
        changedBindings: expect.arrayContaining([expect.any(String)]),
      },
      resolution: { kind: 'replan' },
    })
  })

  it('lists own active plans, withdraws twice without a false refusal (UXT-5 F6, F11)', async () => {
    const planned = await agent.call('migration_plan', {
      target: w.ids.stagingTarget,
      bundles: [columnBundle(newUlid(Date.now()), 'listed_col')],
      defaults: DEFAULTS,
    })
    const id = planned.structuredContent?.['id']
    const listed = await agent.call('plan_list', { state: 'active', actor: 'self' })
    expect(listed.isError, listed.content[0]?.text.slice(0, 300)).toBeUndefined()
    const items = (listed.structuredContent?.['items'] ?? []) as Record<string, unknown>[]
    const mine = items.find((p) => p['id'] === id)
    expect(mine).toMatchObject({ state: 'active', decision: 'allow' })
    // The list carries no change and no rule texts (plan_get has them).
    expect(mine).not.toHaveProperty('change')
    // One client's plans only (REV-AGT R-1): this client's id names it, a foreign one nothing.
    const me = ((await agent.call('whoami', {})).structuredContent?.['client'] ?? {}) as {
      clientId: string
    }
    const own = await agent.call('plan_list', { state: 'active', client: me.clientId })
    const ownItems = (own.structuredContent?.['items'] ?? []) as Record<string, unknown>[]
    expect(ownItems.map((p) => p['id'])).toContain(id)
    expect(ownItems.every((p) => p['clientId'] === me.clientId)).toBe(true)
    const foreign = await agent.call('plan_list', { client: `cli_${newUlid(Date.now())}` })
    expect(foreign.structuredContent?.['items']).toEqual([])
    const once = await agent.call('plan_withdraw', { planId: id })
    expect(once.structuredContent?.['state']).toBe('withdrawn')
    // A withdrawn plan is never told to be applied (REV-AGT R-6).
    expect(once.content[0]?.text).toMatch(/It is withdrawn and can no longer be applied\./)
    expect(once.content[0]?.text).not.toContain('Apply it with plan_apply')
    const twice = await agent.call('plan_withdraw', { planId: id })
    expect(twice.isError, twice.content[0]?.text.slice(0, 300)).toBeUndefined()
    expect(twice.structuredContent?.['state']).toBe('withdrawn')
  })

  it('a denied plan is a refusal with its id and blockers on top (UXT-5 F2)', async () => {
    const denied = await prodAgent.call('migration_plan', {
      target: w.ids.productionTarget,
      bundles: [columnBundle(newUlid(Date.now()), 'denied_col')],
      defaults: DEFAULTS,
    })
    expect(denied.isError).toBe(true)
    const [head, blockers] = (denied.content[0]?.text ?? '').split('\n')
    expect(head).toMatch(/^Refused: PLAN_DENIED\. Next step: .*plan_explain/)
    expect(blockers).toMatch(
      /^Plan pln_\w+ is stored and denied\. Blocked by: .*migration\.staging-evidence.*plan_explain pln_/,
    )
    // The plan exists and is readable; its read says so too.
    const planId = blockers?.match(/^Plan (pln_\w+)/)?.[1]
    const read = await prodAgent.call('plan_get', { planId })
    expect(read.structuredContent?.['state']).toBe('denied')
    expect((read.content[0]?.text ?? '').split('\n')[1]).toMatch(/^Blocked by: /)
  })
})
