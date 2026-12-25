import { appendAuditEvent } from '@exponetdb/audit'
import { newId, systemClock } from '@exponetdb/kernel'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { type McpWorld, mcpWorld } from './support/mcp-int-world.ts'
import type { Person } from './support/node-world.ts'

/**
 * The audit list of somebody whose `audit.read` covers some databases only
 * (authorization.md §1), over the real program and a real PostgreSQL 17
 * Control Store: they get the events of those databases and nothing else.
 */
let w: McpWorld

interface Event {
  readonly id: string
  readonly action: string
  readonly subject: { readonly targetId: string | null; readonly clusterId: string | null }
  readonly refs: { readonly planId: string | null; readonly operationId: string | null }
}

beforeAll(async () => {
  w = await mcpWorld('exdb_it_http_audit_scope')
}, 300_000)

afterAll(async () => {
  await w?.stop()
})

async function audit(person: Person, query = ''): Promise<Event[]> {
  const items: Event[] = []
  let cursor: string | null = null
  do {
    const page = await person.browser.call(
      'GET',
      `/api/v1/audit-events?limit=500${query}${cursor === null ? '' : `&cursor=${encodeURIComponent(cursor)}`}`,
    )
    expect(page.status, page.text).toBe(200)
    items.push(...page.body.items)
    cursor = page.body.nextCursor
  } while (cursor !== null)
  return items
}

/** The database each event is about, worked out here from the plans, not by the search. */
async function targetOf(): Promise<(e: Event) => string | null> {
  const { rows } = await w.db.asSuperuser((c) =>
    c.query<{ plan_id: string; operation_id: string | null; target_id: string | null }>(
      `SELECT p.plan_id, o.operation_id, p.target_id
         FROM operations.plans p LEFT JOIN operations.operations o USING (plan_id)`,
    ),
  )
  const events = await w.db.asSuperuser((c) =>
    c.query<{ event_id: string; named: boolean }>(
      `SELECT event::jsonb ->> 'id' AS event_id, event::jsonb ? 'subject' AS named FROM audit.audit_events`,
    ),
  )
  const named = new Set(events.rows.filter((r) => r.named).map((r) => r.event_id))
  return (e) => {
    if (named.has(e.id)) return e.subject.targetId
    const plan = rows.find(
      (r) =>
        (e.refs.planId === null || r.plan_id === e.refs.planId) &&
        (e.refs.operationId === null || r.operation_id === e.refs.operationId),
    )
    return e.refs.planId === null && e.refs.operationId === null ? null : (plan?.target_id ?? null)
  }
}

const targetsOf = (events: readonly Event[]) => new Set(events.map((e) => e.subject.targetId))

describe('the audit of some databases', () => {
  it('lists the events of the databases a role covers, and none of the installation', async () => {
    const everything = await audit(w.owner)
    expect(targetsOf(everything)).toEqual(
      new Set([null, w.ids.stagingTarget, w.ids.productionTarget]),
    )
    for (const [email, scope, targets] of [
      [
        'one.environment@example.test',
        { kind: 'environment', environmentId: w.ids.staging },
        [w.ids.stagingTarget],
      ],
      [
        'one.product@example.test',
        { kind: 'product', productId: w.ids.product },
        [w.ids.stagingTarget, w.ids.productionTarget],
      ],
    ] as const) {
      const person = await w.invitePerson(email, 'auditor', scope)
      const seen = await audit(person)
      const of = await targetOf()
      const about = (e: Event, ids: readonly string[]) => {
        const target = of(e)
        return target !== null && ids.includes(target)
      }
      const all = await audit(w.owner)
      const expected = all.filter((e) => about(e, targets))
      // Plans, their acceptance and the steps of an operation name no database themselves.
      expect(new Set(expected.map((e) => e.action))).toContain('plan.created')
      expect(new Set(expected.map((e) => e.action))).toContain('operation.accepted')
      for (const target of targets) {
        const ids = (events: readonly Event[]) => events.map((e) => e.id)
        const filtered = all.filter((e) => about(e, [target]))
        expect(ids(await audit(person, `&target=${target}`))).toEqual(ids(filtered))
        // The search itself is not audited, so the owner's list is still the same.
        expect(ids(await audit(w.owner, `&target=${target}`))).toEqual(ids(filtered))
      }
      expect(seen.map((e) => e.id)).toEqual(expected.map((e) => e.id))
      expect(new Set(seen.map(of))).toEqual(new Set(targets))
      // Page by page it is the same list.
      const first = await person.browser.call('GET', '/api/v1/audit-events?limit=1')
      expect(first.body.items.map((e: Event) => e.id)).toEqual([expected[0]?.id])
      // The last page has no cursor: one would say that hidden events follow.
      const whole = await person.browser.call('GET', `/api/v1/audit-events?limit=${seen.length}`)
      expect(whole.body.items).toHaveLength(seen.length)
      expect(whole.body.nextCursor).toBeNull()
      // Their own sign-in is an event of the installation.
      expect((await audit(person, '&actor=self')).map(of)).not.toContain(null)
      // Everything about the whole log stays for the global permission.
      for (const path of ['/api/v1/audit-events/chain', '/api/v1/audit-events/export']) {
        const refused = await person.browser.call('GET', path)
        expect(refused.status, path).toBe(403)
      }
    }
  })

  it('keeps an event for the readers of the whole log when its database is not certain', async () => {
    const { rows } = await w.db.asSuperuser((c) =>
      c.query<{ target_id: string; plan_id: string; operation_id: string }>(
        `SELECT DISTINCT ON (p.target_id) p.target_id, p.plan_id, o.operation_id
           FROM operations.plans p JOIN operations.operations o USING (plan_id)
          WHERE p.target_id IS NOT NULL`,
      ),
    )
    const staging = rows.find((r) => r.target_id === w.ids.stagingTarget)
    const production = rows.find((r) => r.target_id === w.ids.productionTarget)
    if (staging === undefined || production === undefined) throw new Error('operations')
    // Plans that name one database and work on more: copies of a plan with another kind.
    const copies = {
      import_replay: newId('pln', Date.now()),
      restore: newId('pln', Date.now()),
      drill: newId('pln', Date.now()),
      kind_not_sorted: newId('pln', Date.now()),
    }
    await w.db.asSuperuser(async (c) => {
      for (const [id, kind] of [
        [copies.import_replay, 'migration.import.replay'],
        [copies.restore, 'restore.execute'],
        [copies.drill, 'restore.drill'],
        [copies.kind_not_sorted, 'test.kind_nobody_sorted'],
      ]) {
        await c.query(
          `INSERT INTO operations.plans
           SELECT (jsonb_populate_record(p, $2::jsonb || jsonb_build_object('plan_hash',
                    regexp_replace(p.plan_hash, '[0-9a-f]{64}$', encode(sha256($2::text::bytea), 'hex'))))).*
             FROM operations.plans p WHERE p.plan_id = $1`,
          [staging.plan_id, JSON.stringify({ plan_id: id, kind, state: 'active' })],
        )
      }
    })
    const cases = {
      import_replay: { refs: { planId: copies.import_replay } },
      restore: { refs: { planId: copies.restore } },
      drill: { refs: { planId: copies.drill } },
      kind_not_sorted: { refs: { planId: copies.kind_not_sorted } },
      several_named: {
        subject: { targetId: staging.target_id },
        changes: { targetIds: [staging.target_id, production.target_id] },
      },
      one_named: {
        subject: { targetId: staging.target_id },
        changes: { targetIds: [staging.target_id] },
      },
      operation: { refs: { operationId: staging.operation_id } },
      two_databases: { refs: { planId: staging.plan_id, operationId: production.operation_id } },
      unknown_plan: { refs: { planId: newId('pln', Date.now()) } },
      unknown_operation: {
        refs: { planId: staging.plan_id, operationId: newId('op', Date.now()) },
      },
      a_cluster: {
        subject: { clusterId: newId('cls', Date.now()) },
        refs: { planId: staging.plan_id },
      },
      nothing: {},
    }
    await w.db.store('exdb_worker').transaction('test.audit', async (tx) => {
      for (const [name, event] of Object.entries(cases)) {
        await appendAuditEvent(
          tx,
          {
            action: `test.${name}`,
            phase: 'completed',
            actor: { kind: 'system', identityId: null, label: 'system:worker' },
            ...event,
          } as never,
          { clock: systemClock },
        )
      }
    })
    const mine = (events: readonly Event[]) =>
      events.map((e) => e.action).filter((action) => action.startsWith('test.'))
    const person = await w.invitePerson('uncertain@example.test', 'auditor', {
      kind: 'product',
      productId: w.ids.product,
    })
    expect(mine(await audit(person))).toEqual(['test.operation', 'test.one_named'])
    expect(mine(await audit(person, `&target=${staging.target_id}`))).toEqual([
      'test.operation',
      'test.one_named',
    ])
    expect(mine(await audit(person, `&target=${production.target_id}`))).toEqual([])
    expect(mine(await audit(w.owner))).toHaveLength(Object.keys(cases).length)
  })

  it('stays refused for a database outside the role, and for a role without the audit', async () => {
    const person = await w.invitePerson('staging.auditor@example.test', 'auditor', {
      kind: 'environment',
      environmentId: w.ids.staging,
    })
    const other = await person.browser.call(
      'GET',
      `/api/v1/audit-events?target=${w.ids.productionTarget}`,
    )
    expect([403, 404]).toContain(other.status)
    const developer = await w.invitePerson('staging.developer@example.test', 'developer', {
      kind: 'environment',
      environmentId: w.ids.staging,
    })
    const refused = await developer.browser.call('GET', '/api/v1/audit-events')
    expect([refused.status, refused.body?.code]).toEqual([403, 'PERMISSION_DENIED'])
  })

  it('still shows everything to a global auditor', async () => {
    const auditor = await w.invitePerson('global.auditor@example.test', 'auditor', {
      kind: 'global',
    })
    expect(targetsOf(await audit(auditor))).toContain(null)
  })
})
